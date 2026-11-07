"""FastAPI routes for the Bot Federation plugin.

Mounted by Hermes at ``/api/plugins/bot-federation/``. This module is a thin
HTTP layer over :mod:`federation_service`: validation, subprocess handling,
and normalization all live in the service so the page and the agent tools
cannot drift apart.

Every :class:`FederationError` becomes ``{error: {code, message, retryable,
details?}}`` with one of the contract's HTTP statuses (400/409/424/429/503).
Pydantic request failures are reshaped into the same envelope instead of
FastAPI's default ``detail`` array. Every response is ``Cache-Control:
no-store`` because status and inbox payloads are account-scoped. No private
key and no invite token is ever logged or returned from ``/status``.
"""

from __future__ import annotations

import importlib.util
import logging
import sys
import threading
from pathlib import Path
from typing import Any, Callable, List, Optional

from fastapi import APIRouter, Query
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, Response
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field, StrictBool


def _load_service_module():
    """Import the sibling service module in both plugin-loading modes.

    Hermes loads ``dashboard/plugin_api.py`` by file path (no package), while
    tests and tools may import it as ``dashboard.plugin_api``. Try the package
    import, then a same-directory module, then a deterministic file load. The
    last case registers the module in ``sys.modules`` before execution so
    pydantic/FastAPI can resolve annotations.
    """
    sibling = Path(__file__).with_name("federation_service.py")
    try:
        from . import federation_service as module  # type: ignore[import-not-found]

        return module
    except (ImportError, ValueError):
        pass

    try:
        import federation_service as module  # type: ignore[no-redef]

        module_path = getattr(module, "__file__", None)
        if module_path and Path(module_path).resolve() == sibling.resolve():
            return module
    except ImportError:
        pass

    module_name = "hermes_dashboard_plugin_bot_federation_service"
    existing = sys.modules.get(module_name)
    if existing is not None:
        return existing

    spec = importlib.util.spec_from_file_location(module_name, sibling)
    if spec is None or spec.loader is None:  # pragma: no cover - packaging defect
        raise ImportError(f"cannot load {sibling}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(module_name, None)
        raise
    return module


_service_module = _load_service_module()
FederationError = _service_module.FederationError
FederationService = _service_module.FederationService
_LOGGER = logging.getLogger(__name__)


class _ContractRoute(APIRoute):
    """An APIRoute that keeps the contract's error and cache headers.

    The plugin does not own the host FastAPI app, so it cannot install a
    global exception handler. Wrapping each route's handler catches Pydantic's
    ``RequestValidationError`` locally and adds ``Cache-Control: no-store`` to
    every response, including errors.
    """

    def get_route_handler(self) -> Callable[..., Any]:
        original = super().get_route_handler()

        async def handler(request: Any) -> Response:
            try:
                response = await original(request)
            except RequestValidationError as exc:
                return _validation_response(exc)
            if isinstance(response, Response):
                response.headers["Cache-Control"] = "no-store"
            return response

        return handler


router = APIRouter(route_class=_ContractRoute)

_service: Optional[FederationService] = None
_service_lock = threading.Lock()


def get_service() -> FederationService:
    """Return the process-wide service.

    A singleton is required so pending invites minted through this process
    remain visible on subsequent status calls.
    """
    global _service
    instance = _service
    if instance is None:
        with _service_lock:
            if _service is None:
                _service = FederationService()
            instance = _service
    return instance


_ERROR_STATUS = {
    "invalid_target": 400,
    "invalid_code": 400,
    "invalid_federation": 400,
    "invalid_message": 400,
    "human_approval_required": 409,
    "bfed_missing": 424,
    "identity_missing": 424,
    "rate_limited": 429,
    "bfed_error": 503,
    "timeout": 503,
}


def http_status_for_code(code: str) -> int:
    """Contract mapping from a structured error code to an HTTP status."""
    return _ERROR_STATUS.get(str(code), 503)


def _error_response(error: FederationError) -> JSONResponse:
    return JSONResponse(
        status_code=http_status_for_code(error.code),
        content={"error": error.as_dict()},
        headers={"Cache-Control": "no-store"},
    )


# Pydantic field name -> contract error code. No user input is echoed back.
_FIELD_CODES = {
    "target": "invalid_target",
    "label": "invalid_target",
    "code": "invalid_code",
    "federation_id": "invalid_federation",
    "text": "invalid_message",
    "max": "invalid_message",
    "grants": "invalid_message",
    "accepts": "invalid_message",
    "confirm": "human_approval_required",
}


def _validation_response(exc: RequestValidationError) -> JSONResponse:
    errors = exc.errors()
    field = ""
    reason = "invalid"
    if errors:
        loc = errors[0].get("loc") or ()
        if loc:
            field = str(loc[-1])
        reason = str(errors[0].get("type") or "invalid")
    code = _FIELD_CODES.get(field, "invalid_message")
    details: dict[str, Any] = {"field": field or None, "reason": reason}
    details["fields"] = [
        {
            "field": str((error.get("loc") or ("",))[-1]),
            "reason": str(error.get("type") or "invalid"),
        }
        for error in errors[:8]
    ]
    return _error_response(
        FederationError(
            code,
            "The request was not valid. Check the field values and try again.",
            details=details,
        )
    )


def _call(fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
    try:
        return fn(*args, **kwargs)
    except FederationError as error:
        return _error_response(error)
    except Exception as error:  # noqa: BLE001 - never leak a traceback to the page
        _LOGGER.error(
            "Bot Federation API request failed: %s", type(error).__name__
        )
        return _error_response(
            FederationError(
                "bfed_error",
                "The Bot Federation service failed to complete the request.",
                details={"reason": type(error).__name__},
            )
        )


# ----------------------------------------------------------------------
# Request bodies
# ----------------------------------------------------------------------


class InviteRequest(BaseModel):
    target: str = Field(min_length=1, max_length=2048)
    label: Optional[str] = Field(default=None, max_length=120)


class PreviewRequest(BaseModel):
    code: str = Field(min_length=1, max_length=204)


class AcceptRequest(BaseModel):
    code: str = Field(min_length=1, max_length=204)
    confirm: StrictBool = False
    grants: Optional[List[str]] = Field(default=None, max_length=16)
    accepts: Optional[List[str]] = Field(default=None, max_length=16)


class MessageRequest(BaseModel):
    text: str = Field(min_length=1, max_length=8000)


class RevokeRequest(BaseModel):
    confirm: StrictBool = False


# ----------------------------------------------------------------------
# Routes
# ----------------------------------------------------------------------


def _public_status(service: Any) -> Any:
    """Strip invite secrets from a status payload as a last line of defense.

    The service already returns ``has_code`` instead of ``token``/``link``.
    This guard keeps the API contract even if a future service change or a
    stubbed service regresses: ``/status`` must never carry a bearer code.
    """
    body = service.status()
    if not isinstance(body, dict):
        return body
    body = dict(body)
    pending = body.get("pending")
    if isinstance(pending, list):
        safe_pending: list[dict[str, Any]] = []
        for item in pending:
            if not isinstance(item, dict):
                continue
            safe_item = {
                key: value
                for key, value in item.items()
                if key not in {"token", "link"}
            }
            safe_item["has_code"] = bool(item.get("token")) or bool(
                item.get("has_code")
            )
            safe_pending.append(safe_item)
        body["pending"] = safe_pending
    return body


@router.get("/status")
def get_status() -> Any:
    # service.status() returns pending invites with has_code only. Invite
    # tokens exist only in the response to the create call that minted them.
    return _call(lambda: _public_status(get_service()))


@router.get("/peers")
def get_peers() -> Any:
    return _call(lambda: {"peers": get_service().list_peers()})


@router.post("/invites/preview")
def preview_invite(payload: PreviewRequest) -> Any:
    return _call(lambda: get_service().preview_invite(payload.code))


@router.post("/invites")
def create_invite(payload: InviteRequest) -> Any:
    return _call(
        lambda: get_service().create_invite(payload.target, payload.label)
    )


@router.post("/invites/accept")
def accept_invite(payload: AcceptRequest) -> Any:
    if payload.confirm is not True:
        return _error_response(
            FederationError(
                "human_approval_required",
                "Accepting an invite requires an explicit confirmation from "
                "the person using this page.",
                details={"reason": "confirm_required"},
            )
        )

    def run() -> dict[str, Any]:
        federation = get_service().accept_invite(
            payload.code, grants=payload.grants, accepts=payload.accepts
        )
        peer_raw = federation.get("peer")
        if not isinstance(peer_raw, dict):
            peer_raw = {}
        peer = {
            key: peer_raw.get(key) if isinstance(peer_raw.get(key), str) else ""
            for key in ("bot_id", "account_id", "org_id")
        }
        # Preserve the CLI's real status. "unknown" is a valid answer; never
        # promote it to "active".
        return {
            "status": federation.get("status") or "unknown",
            "federation_id": federation.get("federation_id") or "",
            "peer": peer,
            "safety_number": federation.get("safety_number") or "",
        }

    return _call(run)


@router.post("/federations/{federation_id}/messages")
def send_message(federation_id: str, payload: MessageRequest) -> Any:
    def run() -> dict[str, Any]:
        result = get_service().send(federation_id, payload.text)
        return {
            "envelope_id": result.get("envelope_id"),
            "seq": result.get("seq"),
        }

    return _call(run)


@router.get("/inbox")
def get_inbox(max: int = Query(default=25, ge=1, le=100)) -> Any:
    # Cache only. This route must never run `bfed inbox`; that is what
    # POST /inbox/fetch is for.
    return _call(lambda: {"messages": get_service().inbox(max)})


@router.post("/inbox/fetch")
def fetch_inbox(max: int = Query(default=25, ge=1, le=100)) -> Any:
    def run() -> dict[str, Any]:
        messages = get_service().fetch_inbox(max)
        return {"messages": messages}

    return _call(run)


@router.post("/federations/{federation_id}/revoke")
def revoke_federation(federation_id: str, payload: RevokeRequest) -> Any:
    if payload.confirm is not True:
        return _error_response(
            FederationError(
                "human_approval_required",
                "Revoking a federation requires an explicit confirmation from "
                "the person using this page.",
                details={"reason": "confirm_required"},
            )
        )

    def run() -> dict[str, Any]:
        result = get_service().revoke(federation_id)
        body: dict[str, Any] = {
            "status": result.get("status") or "unknown",
            "federation_id": result.get("federation_id") or federation_id,
        }
        for key in ("purged_messages", "cancelled_offers"):
            value = result.get(key)
            if isinstance(value, int) and not isinstance(value, bool):
                body[key] = value
        return body

    return _call(run)


@router.get("/setup")
def get_setup() -> Any:
    return _call(lambda: get_service().setup_instructions())


@router.get("/health")
def get_health() -> Any:
    return _call(lambda: get_service().health())
