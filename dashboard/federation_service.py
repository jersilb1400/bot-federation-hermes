"""Bot Federation sidecar service for the Hermes dashboard and agent tools.

This module is deliberately pure Python: no FastAPI, no Hermes imports, and no
dependency on ``bfed`` at import time. The verified ``bfed`` CLI is invoked as
an argument list (never through a shell) and its JSON stdout is normalized into
the small shapes the dashboard renders.

Design rules are documented in README.md and SECURITY.md:

* The service never returns or logs private keys, provider credentials, or
  invite tokens that it did not just mint.
* ``bfed`` is optional. A missing binary is a structured ``bfed_missing``
  error, not an import-time crash.
* Tests inject ``runner`` so no test needs a real binary or network.
* Production identity lives under ``$HERMES_HOME/federation``; the development
  path is never hardcoded. ``BFED_HOME`` and the constructor argument override
  the base for development.
* The inbox is cache-first. ``inbox()`` only reads the local cache;
  ``fetch_inbox()`` is the single explicit drain of the relay.
* Each CLI invocation is serialized with an OS file lock and bounded by a
  45-second timeout (below the host's 60-second ceiling).
"""

from __future__ import annotations

import copy
import errno
import inspect
import ipaddress
import json
import logging
import os
import re
import secrets
import shlex
import shutil
import stat
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any, Callable, Iterator, Mapping, Optional, Sequence
from urllib.parse import parse_qs, urlsplit, urlunsplit

try:  # POSIX file locking; Windows falls back to the in-process lock.
    import fcntl  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - Windows only
    fcntl = None  # type: ignore[assignment]

__all__ = [
    "FederationError",
    "FederationService",
    "RunResult",
    "ERROR_CODES",
]

_LOGGER = logging.getLogger(__name__)

ERROR_CODES = frozenset(
    {
        "bfed_missing",
        "identity_missing",
        "invalid_target",
        "invalid_code",
        "invalid_federation",
        "invalid_message",
        "rate_limited",
        "human_approval_required",
        "bfed_error",
        "timeout",
    }
)

_ACCOUNT_RE = re.compile(r"acct_[A-Za-z0-9]{8,64}\Z")
_FEDERATION_RE = re.compile(r"fed_[A-Za-z0-9]{8,64}\Z")
_INVITE_RE = re.compile(r"bfi_[A-Za-z0-9_-]{20,200}\Z")
_INVITE_ID_RE = re.compile(r"inv_[A-Za-z0-9]{8,64}\Z")
_PROFILE_RE = re.compile(r"[A-Za-z0-9._-]{1,64}\Z")
_SCOPE_RE = re.compile(r"[a-z][a-z0-9_.]{0,40}\Z")
_BOT_RE = re.compile(r"bot_[A-Za-z0-9]{8,64}\Z")
_ORG_RE = re.compile(r"org_[A-Za-z0-9]{8,64}\Z")
# Identity files are written by bfed, but a hand-created development identity
# may use a short account id (the CLI's own quickstart uses acct_ada). Targets
# still have to satisfy the contract's stricter regex.
_ID_ACCOUNT_RE = re.compile(r"acct_[A-Za-z0-9]{3,80}\Z")
_ID_BOT_RE = re.compile(r"bot_[A-Za-z0-9]{3,80}\Z")
_STATUS_RE = re.compile(r"[a-z][a-z0-9_]{0,31}\Z")

# Used only to scrub potential secrets out of CLI diagnostics before they reach
# an API response. The service itself never logs a token.
_INVITE_TOKEN_RE = re.compile(r"bfi_[A-Za-z0-9_-]{10,}")
_ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_CLI_CODE_RE = re.compile(r"✗\s*([a-z][a-z0-9_]{2,40}):")
_PRIVATE_FIELD_RE = re.compile(
    r"(?i)(\"?(?:ik_private|ck_private|owner_private|spk_private|private_key|privatekey)"
    r"\"?\s*[:=]\s*)(\"[^\"]*\"|\S+)"
)
_BEARER_RE = re.compile(r"(?i)\b(bearer)\s+[A-Za-z0-9._~+/=-]{8,}")
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b")
_URL_CRED_RE = re.compile(r"(?i)([a-z][a-z0-9+.-]*://)[^\s/@:]+(?::[^\s/@]*)?@")
_API_KEY_RE = re.compile(r"\bsk-[A-Za-z0-9_-]{10,}\b")

_DEFAULT_PROFILE = "default"
_DEFAULT_TIMEOUT = 45.0
_LOCK_TIMEOUT = 10.0
_MAX_TEXT = 8000
_MAX_LABEL = 120
_MAX_PENDING = 50
_MAX_INBOX = 100
_MAX_CACHE_MESSAGES = 500
_MAX_IDENTITY_BYTES = 64 * 1024
_MAX_CACHE_BYTES = 8 * 1024 * 1024
_MAX_SCOPES = 16

_CHAT_SCOPES = ("chat.send", "chat.receive")
_RELAY_PLACEHOLDER = "https://your-relay.example"

# Protocol errors that map onto the smaller contract vocabulary. A protocol
# code that is not listed falls through to bfed_error (the CLI did its job and
# the relay rejected the request for a reason this service cannot express).
# Only exact protocol codes count: free-text stderr is never treated as a
# human-approval signal.
_PROTOCOL_MAP = {
    "human_approval_required": "human_approval_required",
    "human_approval_invalid": "human_approval_required",
    "human_approval_stale": "human_approval_required",
    "rate_limited": "rate_limited",
    "invite_attempts_exhausted": "rate_limited",
    "invite_not_found": "invalid_code",
    "invite_expired": "invalid_code",
    "invite_already_used": "invalid_code",
    "invite_revoked": "invalid_code",
    "invite_binding_mismatch": "invalid_code",
    "invite_token_invalid": "invalid_code",
    "identity_unknown": "identity_missing",
    "identity_mismatch": "identity_missing",
    "federation_not_found": "invalid_federation",
    "federation_revoked": "invalid_federation",
    "federation_peer_mismatch": "invalid_federation",
    "payload_too_large": "invalid_message",
    "plaintext_forbidden": "invalid_message",
    "bad_request": "invalid_message",
    "internal": "bfed_error",
    "conflict": "bfed_error",
    "quota_exceeded": "bfed_error",
    "org_suspended": "bfed_error",
    "mailbox_full": "bfed_error",
}

_RETRYABLE_PROTOCOL_CODES = frozenset({"internal", "conflict"})


class FederationError(Exception):
    """A structured, render-safe Bot Federation failure.

    ``code`` is one of :data:`ERROR_CODES`. ``details`` must never contain a
    token, private key, message body, or provider credential.
    """

    def __init__(
        self,
        code: str,
        message: str,
        retryable: bool = False,
        details: Optional[dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.code = str(code)
        self.message = str(message)
        self.retryable = bool(retryable)
        self.details = details

    def as_dict(self) -> dict[str, Any]:
        """The ``{error: {...}}`` payload the plugin API returns."""
        payload: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        if self.details:
            payload["details"] = self.details
        return payload

    def __repr__(self) -> str:  # pragma: no cover - debugging aid only
        return f"FederationError(code={self.code!r}, message={self.message!r})"


@dataclass(frozen=True)
class RunResult:
    """The subset of ``subprocess.CompletedProcess`` the service relies on.

    Injected runners may return this type, a ``CompletedProcess``, or any
    object with ``returncode``/``stdout``/``stderr`` attributes.
    """

    returncode: int
    stdout: str = ""
    stderr: str = ""


# A runner receives an argv list, never a shell string. ``stdin`` carries the
# invite code or message body (both secrets from the process-table's point of
# view) and ``timeout`` is in seconds.
Runner = Callable[..., Any]


def _supports_kwarg(fn: Callable[..., Any], name: str) -> bool:
    """Whether ``fn`` can be called with ``name=``.

    The contract only promises an injectable callable, so a minimal runner
    ``def runner(argv): ...`` is valid too. Inspect once at construction rather
    than catching TypeError from inside a runner and accidentally calling it
    twice.
    """
    try:
        parameters = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return True
    if name in parameters:
        return True
    return any(
        parameter.kind is inspect.Parameter.VAR_KEYWORD
        for parameter in parameters.values()
    )


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return str(value)


def _result_field(result: Any, name: str, default: Any = None) -> Any:
    if isinstance(result, Mapping):
        return result.get(name, default)
    return getattr(result, name, default)


def _scrub(text: Any, limit: int = 400) -> str:
    """Strip terminal escapes and secret-looking values from diagnostics."""
    clean = _ANSI_RE.sub("", _text(text))
    clean = _INVITE_TOKEN_RE.sub("[redacted invite code]", clean)
    clean = _PRIVATE_FIELD_RE.sub(r"\1[redacted]", clean)
    clean = _BEARER_RE.sub(r"\1 [redacted]", clean)
    clean = _JWT_RE.sub("[redacted jwt]", clean)
    clean = _URL_CRED_RE.sub(r"\1[redacted]@", clean)
    clean = _API_KEY_RE.sub("[redacted key]", clean)
    clean = " ".join(clean.split())
    if len(clean) > limit:
        clean = clean[:limit].rstrip() + "…"
    return clean


def _first_cli_error(stderr: Any) -> tuple[Optional[str], str]:
    """Return ``(protocol_code, message)`` from bfed's stderr.

    bfed prints typed protocol errors as ``✗ code: message`` and generic
    failures as ``✗ message``. Only the first diagnostic line is used; hints
    and docs URLs are deliberately not echoed.
    """
    clean = _ANSI_RE.sub("", _text(stderr))
    clean = _INVITE_TOKEN_RE.sub("[redacted invite code]", clean)
    fallback: Optional[str] = None
    for raw_line in clean.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = _CLI_CODE_RE.search(line)
        if match:
            return match.group(1), _scrub(line[match.end() :].strip())
        if line.startswith("✗"):
            if fallback is None:
                fallback = _scrub(line.lstrip("✗ ").strip())
            continue
        # A generic Error line, e.g. "Error: no identity..." still says more
        # than a bare exit code.
        if line.lower().startswith("error:") and fallback is None:
            fallback = _scrub(line.split(":", 1)[1].strip())
            continue
        if fallback is None:
            fallback = _scrub(line)
    return None, fallback or ""


def _int_or_none(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _is_loopback(host: str) -> bool:
    candidate = host.strip().lower().rstrip(".")
    if candidate == "localhost":
        return True
    try:
        return ipaddress.ip_address(candidate).is_loopback
    except ValueError:
        return False


def _sanitize_relay_url(value: Any) -> str:
    """Validate and canonicalize a relay base URL.

    A relay base URL is not a credential store: userinfo, query strings, and
    fragments are rejected outright rather than silently stripped, because a
    URL like ``https://relay/?token=…`` would otherwise leak that token into
    an invite link or the renderer. HTTPS is required except for explicit
    loopback relay URLs used during local development.
    """
    raw = _text(value).strip()
    if not raw:
        return ""
    if any(ord(char) < 0x20 or ord(char) == 0x7F for char in raw):
        return ""
    if "\\" in raw:
        return ""
    try:
        parts = urlsplit(raw)
    except ValueError:
        return ""
    scheme = parts.scheme.lower()
    if scheme not in {"http", "https"} or not parts.netloc:
        return ""
    if parts.username is not None or parts.password is not None:
        return ""
    if parts.query or parts.fragment:
        return ""
    try:
        host = parts.hostname
        port = parts.port
    except ValueError:
        return ""
    if not host or any(char in parts.netloc for char in " \t\r\n"):
        return ""
    if scheme == "http" and not _is_loopback(host):
        return ""

    if ":" in host and not host.startswith("["):
        host_repr = f"[{host}]"
    else:
        host_repr = host
    netloc = f"{host_repr}:{port}" if port is not None else host_repr
    path = parts.path.rstrip("/")
    return urlunsplit((scheme, netloc, path, "", ""))


def _build_invite_link(relay: str, token: str) -> str:
    """Build ``<relay>/accept#invite=<token>`` with urlsplit/urlunsplit.

    The token is a fragment, never a query parameter: fragments are not sent
    to the relay's HTTP server or written to its access logs.
    """
    parts = urlsplit(relay)
    path = (parts.path.rstrip("/") + "/accept") or "/accept"
    return urlunsplit((parts.scheme, parts.netloc, path, "", f"invite={token}"))


def _string_list(value: Any, *, max_items: int = 32) -> list[str]:
    """Return a bounded list of scope-shaped strings, dropping anything else."""
    if not isinstance(value, (list, tuple)):
        return []
    items: list[str] = []
    for entry in value:
        if not isinstance(entry, str):
            continue
        cleaned = entry.strip()
        if not cleaned or not _SCOPE_RE.fullmatch(cleaned):
            continue
        if cleaned not in items:
            items.append(cleaned)
        if len(items) >= max_items:
            break
    return items


def _clean_text_field(value: Any, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    cleaned = value.strip()
    if not cleaned or len(cleaned) > limit:
        return ""
    if any(ord(char) < 32 or ord(char) == 127 for char in cleaned):
        return ""
    return cleaned


def _clean_text_list(
    value: Any, *, max_items: int = 32, limit: int = 64
) -> list[str]:
    """Return a bounded list of clean display strings, dropping anything else."""
    if not isinstance(value, (list, tuple)):
        return []
    items: list[str] = []
    for entry in value:
        cleaned = _clean_text_field(entry, limit)
        if not cleaned or cleaned in items:
            continue
        items.append(cleaned)
        if len(items) >= max_items:
            break
    return items


def _clean_int_map(value: Any, *, max_items: int = 32) -> dict[str, int]:
    """Return a bounded name -> integer map (e.g. bot-class certificate limits)."""
    if not isinstance(value, Mapping):
        return {}
    cleaned: dict[str, int] = {}
    for key, entry in value.items():
        if not isinstance(key, str):
            continue
        name = key.strip()
        if not _SCOPE_RE.fullmatch(name):
            continue
        number = _int_or_none(entry)
        if number is None:
            continue
        cleaned[name] = number
        if len(cleaned) >= max_items:
            break
    return cleaned


class FederationService:
    """Thin, testable wrapper over the ``bfed`` CLI.

    ``bfed_home`` is the ``BFED_HOME`` base directory. ``bfed_bin`` overrides
    the binary path; otherwise ``BFED_BIN`` and ``shutil.which("bfed")`` are
    consulted. ``runner`` is injectable for tests; it receives the argv list
    and, when its signature supports them, ``stdin=`` and ``timeout=``
    keyword arguments, and returns a result with
    ``returncode``/``stdout``/``stderr``.
    """

    def __init__(
        self,
        bfed_home: Optional[str] = None,
        bfed_bin: Optional[str] = None,
        runner: Optional[Runner] = None,
    ) -> None:
        self._bfed_bin_arg = str(bfed_bin) if bfed_bin else None
        self._home, self._profile = self._resolve_home(bfed_home)
        self._profile_problem: Optional[FederationError] = None
        if not self._valid_profile(self._profile):
            self._profile_problem = FederationError(
                "identity_missing",
                "The configured Bot Federation profile name is not valid. "
                "Use 1-64 letters, digits, dots, dashes, or underscores.",
                details={"reason": "invalid_profile"},
            )
        self._lock = threading.RLock()
        self._pending: list[dict[str, Any]] = []
        self._runner_injected = runner is not None

        if runner is None:
            env = self._build_env()
            cwd = self._safe_cwd()
            self._runner: Runner = _default_runner(env=env, cwd=cwd)
            self._runner_stdin = True
            self._runner_timeout = True
        else:
            self._runner = runner
            self._runner_stdin = _supports_kwarg(runner, "stdin")
            self._runner_timeout = _supports_kwarg(runner, "timeout")

    # ------------------------------------------------------------------
    # Location / process plumbing
    # ------------------------------------------------------------------
    @staticmethod
    def _hermes_home() -> Path:
        configured = os.environ.get("HERMES_HOME", "").strip()
        if configured:
            return Path(configured).expanduser()
        return Path.home() / ".hermes"

    @classmethod
    def _resolve_home(cls, bfed_home: Optional[str]) -> tuple[Path, str]:
        """Resolve the BFED_HOME base and the bfed profile name.

        An explicit home (constructor or ``$BFED_HOME``) is treated exactly
        like the CLI treats ``BFED_HOME``: the CLI appends the profile name.
        When no override is present the production layout is
        ``$HERMES_HOME/federation/<profile>/identity.json``, so the base is
        ``$HERMES_HOME/federation`` and the profile comes from the Hermes
        profile.
        """
        explicit = (str(bfed_home) if bfed_home is not None else "").strip()
        if not explicit:
            explicit = os.environ.get("BFED_HOME", "").strip()
        if explicit:
            return Path(explicit).expanduser().resolve(), _DEFAULT_PROFILE

        profile = (
            os.environ.get("HERMES_PROFILE_NAME", "").strip()
            or os.environ.get("HERMES_PROFILE", "").strip()
            or os.environ.get("BFED_PROFILE", "").strip()
            or _DEFAULT_PROFILE
        )
        return (cls._hermes_home() / "federation").resolve(), profile

    @staticmethod
    def _valid_profile(profile: str) -> bool:
        return bool(_PROFILE_RE.fullmatch(profile)) and profile not in {".", ".."}

    @property
    def bfed_home(self) -> str:
        return str(self._home)

    @property
    def profile(self) -> str:
        return self._profile

    @property
    def identity_path(self) -> str:
        if self._profile_problem is not None:
            return ""
        return str(self._home / self._profile / "identity.json")

    def _build_env(self) -> dict[str, str]:
        """A minimal child environment.

        Hermes' own provider keys are intentionally not inherited: the relay
        client needs PATH/HOME and TLS trust, not the agent's credentials.
        """
        env: dict[str, str] = {}
        for key in (
            "PATH",
            "HOME",
            "LANG",
            "LC_ALL",
            "TMPDIR",
            "TEMP",
            "TMP",
            "SYSTEMROOT",
            "WINDIR",
            "PATHEXT",
            "COMSPEC",
            "SSL_CERT_FILE",
            "SSL_CERT_DIR",
            "NODE_EXTRA_CA_CERTS",
            "BFED_RELAY",
        ):
            value = os.environ.get(key)
            if value:
                env[key] = value
        if not env.get("PATH"):
            env["PATH"] = os.defpath
        env["NO_COLOR"] = "1"
        env["BFED_HOME"] = str(self._home)
        return env

    @staticmethod
    def _safe_cwd() -> str:
        try:
            home = Path.home()
            if home.is_dir():
                return str(home)
        except (OSError, RuntimeError):
            pass
        return os.getcwd()

    def _resolve_binary(self) -> Optional[str]:
        """Resolve ``bfed`` to an absolute, regular, executable path.

        An explicit ``bfed_bin``/``BFED_BIN`` wins over ``PATH``. A bare name
        is looked up through ``PATH``; anything that does not resolve to a
        regular executable is treated as missing rather than executed.
        """
        candidate = (self._bfed_bin_arg or os.environ.get("BFED_BIN", "")).strip()
        if not candidate:
            found = shutil.which("bfed")
        else:
            expanded = os.path.expanduser(candidate)
            if os.sep in expanded or (os.altsep and os.altsep in expanded):
                found = expanded
            else:
                found = shutil.which(expanded)
                if found is None and os.path.isfile(expanded):
                    found = expanded
        if not found:
            return None
        absolute = os.path.abspath(found)
        try:
            real = os.path.realpath(absolute, strict=True)
        except (OSError, ValueError):
            return None
        try:
            info = os.stat(real)
        except OSError:
            return None
        if not stat.S_ISREG(info.st_mode):
            return None
        if os.name != "nt" and not os.access(real, os.X_OK):
            return None
        return real

    def _binary_for_argv(self) -> Optional[str]:
        """The executable name/path to put at argv[0].

        An injected runner stands in for bfed in tests, so the binary does not
        have to exist on the test machine. An explicit bfed_bin/BFED_BIN still
        wins: that is how a caller tests the bfed_missing state with a runner.
        """
        binary = self._resolve_binary()
        if binary is not None:
            return binary
        explicit = (self._bfed_bin_arg or os.environ.get("BFED_BIN", "")).strip()
        if self._runner_injected and not explicit:
            return "bfed"
        return None

    def bfed_available(self) -> bool:
        return self._binary_for_argv() is not None

    def _bfed_missing(self) -> FederationError:
        return FederationError(
            "bfed_missing",
            "The Bot Federation CLI (bfed) is not installed or could not be found. "
            "Install @bot-federation/cli, or set BFED_BIN to its path.",
            details={
                "install_command": "npm install --global --ignore-scripts --no-audit --no-fund @bot-federation/cli@0.1.0",
                "binary_env": "BFED_BIN",
            },
        )

    def _identity_missing(self, reason: Optional[str] = None) -> FederationError:
        details: dict[str, Any] = {
            "profile": self._profile,
            "home": str(self._home),
            "identity_path": self.identity_path,
            "init_command": self._init_command(),
        }
        if reason:
            details["reason"] = reason
        return FederationError(
            "identity_missing",
            "No Bot Federation identity is configured for this Hermes profile. "
            "Create one with `bfed init`.",
            details=details,
        )

    def _init_command(self, relay: Optional[str] = None) -> str:
        binary = self._binary_for_argv() or "bfed"
        # This must never call _configured_relay(): an identity read error
        # constructs an identity_missing error, whose details include this
        # command. Reading the identity here would recurse forever on a
        # symlink/FIFO/oversized identity file.
        resolved_relay = relay or _sanitize_relay_url(
            os.environ.get("BFED_RELAY", "")
        )
        argv = [
            binary,
            "--profile",
            self._profile,
            "--relay",
            resolved_relay or _RELAY_PLACEHOLDER,
            "init",
            "--account",
            "acct_your_hermes_account_id",
        ]
        return f"BFED_HOME={shlex.quote(str(self._home))} {shlex.join(argv)}"

    def _safe_identity_path(self) -> Path:
        """Return the identity path only when it stays inside the profile.

        A profile name is validated by regex, and the resolved identity path
        must still live under the (already resolved) federation home. That
        second check catches a profile directory that is a symlink pointing
        somewhere else.
        """
        if self._profile_problem is not None:
            raise self._profile_problem
        candidate = self._home / self._profile / "identity.json"
        try:
            resolved = candidate.resolve(strict=False)
        except (OSError, RuntimeError) as exc:
            raise self._identity_missing("unresolvable_identity_path") from exc
        try:
            home = self._home.resolve(strict=False)
        except (OSError, RuntimeError) as exc:
            raise self._identity_missing("unresolvable_home") from exc
        if resolved != home and not resolved.is_relative_to(home):
            raise self._identity_missing("identity_outside_home")
        return candidate

    def _load_identity_data(self) -> Optional[dict[str, Any]]:
        """Read and parse ``identity.json`` safely; internal use only.

        The returned mapping is the raw file content, which includes private
        key fields. Callers inside this module must project it (public fields
        or a boolean) before anything leaves the service.

        The file is opened with ``O_NOFOLLOW`` after an ``lstat`` regular-file
        check, so a symlink or FIFO can never make the dashboard read (or
        block on) an unexpected path.
        """
        path = self._safe_identity_path()
        try:
            before = path.lstat()
        except FileNotFoundError:
            return None
        except OSError as exc:
            raise FederationError(
                "bfed_error",
                "The local Bot Federation identity could not be read.",
                details={"reason": type(exc).__name__},
            ) from exc

        if stat.S_ISLNK(before.st_mode):
            raise self._identity_missing("identity_symlink")
        if not stat.S_ISREG(before.st_mode):
            raise self._identity_missing("identity_not_regular_file")
        if before.st_size > _MAX_IDENTITY_BYTES:
            raise self._identity_missing("identity_too_large")

        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
        try:
            descriptor = os.open(path, flags)
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise self._identity_missing("identity_symlink") from exc
            if isinstance(exc, FileNotFoundError):
                return None
            raise FederationError(
                "bfed_error",
                "The local Bot Federation identity could not be read.",
                details={"reason": type(exc).__name__},
            ) from exc

        try:
            after = os.fstat(descriptor)
            if not stat.S_ISREG(after.st_mode):
                raise self._identity_missing("identity_not_regular_file")
            if after.st_size > _MAX_IDENTITY_BYTES:
                raise self._identity_missing("identity_too_large")
            if after.st_mode & 0o077:
                _LOGGER.warning(
                    "Bot Federation identity %s is readable by other users; "
                    "bfed expects mode 0600.",
                    path,
                )
            with os.fdopen(descriptor, "r", encoding="utf-8", errors="replace") as handle:
                descriptor = -1  # owned by the file object now
                raw = handle.read(_MAX_IDENTITY_BYTES + 1)
        finally:
            if descriptor >= 0:
                os.close(descriptor)

        if len(raw.encode("utf-8", "replace")) > _MAX_IDENTITY_BYTES:
            raise self._identity_missing("identity_too_large")
        try:
            data = json.loads(raw)
        except (TypeError, ValueError) as exc:
            raise FederationError(
                "identity_missing",
                "The local Bot Federation identity file is unreadable. "
                "Recreate it with `bfed init`.",
                details={"identity_path": str(path)},
            ) from exc
        if not isinstance(data, dict):
            return None
        return data

    def _read_identity(self) -> Optional[dict[str, Any]]:
        """Read only the public identity fields; never return key material."""
        data = self._load_identity_data()
        if data is None:
            return None

        bot_id = data.get("bot_id")
        account_id = data.get("account_id")
        if not isinstance(bot_id, str) or not _ID_BOT_RE.fullmatch(bot_id.strip()):
            return None
        if not isinstance(account_id, str) or not _ID_ACCOUNT_RE.fullmatch(
            account_id.strip()
        ):
            return None

        relay_raw = data.get("relay_url") or data.get("relay") or ""
        relay = _sanitize_relay_url(relay_raw)
        identity: dict[str, Any] = {
            "bot_id": bot_id.strip(),
            "account_id": account_id.strip(),
            "relay": relay,
        }
        if _text(relay_raw).strip() and not relay:
            identity["relay_invalid"] = True
        created_at = _int_or_none(data.get("created_at"))
        if created_at is not None:
            identity["created_at"] = created_at
        return identity

    def _identity_has_bot_class_cert(self) -> bool:
        """Whether the stored identity carries a bot-class certificate.

        Only the presence of the ``botClassCert`` key (a non-empty object) is
        inspected. The certificate's contents, signature, and any key fields
        are never copied out of the identity file by this check.
        """
        try:
            data = self._load_identity_data()
        except FederationError:
            return False
        if not isinstance(data, Mapping):
            return False
        cert = data.get("botClassCert")
        return isinstance(cert, Mapping) and bool(cert)

    def _require_identity(self) -> dict[str, Any]:
        identity = self._read_identity()
        if identity is None:
            raise self._identity_missing()
        return identity

    def _require_ready(self) -> tuple[str, dict[str, Any]]:
        binary = self._binary_for_argv()
        if binary is None:
            raise self._bfed_missing()
        return binary, self._require_identity()

    def _configured_relay(self) -> str:
        relay = ""
        try:
            identity = self._read_identity()
        except FederationError:
            identity = None
        if identity is not None:
            relay = identity.get("relay") or ""
        if not relay:
            relay = _sanitize_relay_url(os.environ.get("BFED_RELAY", ""))
        return relay

    # ------------------------------------------------------------------
    # Locking / subprocess execution
    # ------------------------------------------------------------------
    @contextmanager
    def _file_lock(self) -> Iterator[None]:
        """Serialize bfed invocations across processes with an OS file lock.

        The lock lives under the profile directory, is released before the
        result is normalized for the caller, and never leaks a descriptor.
        """
        if self._profile_problem is not None:
            raise self._profile_problem
        profile_dir = self._home / self._profile
        if not profile_dir.is_dir():
            # No profile means no identity; the caller raises before this in
            # normal operation. Do not create directories as a side effect.
            yield
            return
        lock_path = profile_dir / ".bfed.lock"
        flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
        try:
            descriptor = os.open(lock_path, flags, 0o600)
        except OSError as exc:
            raise FederationError(
                "bfed_error",
                "A local Bot Federation lock could not be opened.",
                details={"reason": type(exc).__name__},
            ) from exc
        try:
            if fcntl is not None:
                deadline = time.monotonic() + _LOCK_TIMEOUT
                while True:
                    try:
                        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        break
                    except OSError as exc:
                        if exc.errno not in (errno.EACCES, errno.EAGAIN):
                            raise FederationError(
                                "bfed_error",
                                "A local Bot Federation lock could not be acquired.",
                                details={"reason": type(exc).__name__},
                            ) from exc
                        if time.monotonic() >= deadline:
                            raise FederationError(
                                "timeout",
                                "Another Bot Federation command is still running. "
                                "Wait for it to finish and try again.",
                                retryable=True,
                                details={"operation": "lock"},
                            ) from exc
                        time.sleep(0.05)
            yield
        finally:
            try:
                if fcntl is not None:
                    try:
                        fcntl.flock(descriptor, fcntl.LOCK_UN)
                    except OSError:  # pragma: no cover - best effort unlock
                        pass
            finally:
                os.close(descriptor)

    def _execute(
        self,
        args: Sequence[str],
        operation: str,
        *,
        stdin: Optional[str] = None,
        timeout: float = _DEFAULT_TIMEOUT,
        json_output: bool = True,
    ) -> Any:
        """Run bfed under both locks and return parsed JSON (or raw stdout).

        A non-zero exit is classified into a :class:`FederationError`; no
        traceback, argv, or user payload is ever placed in the error.
        """
        binary = self._binary_for_argv()
        if binary is None:
            raise self._bfed_missing()

        argv = [binary]
        if json_output:
            argv.append("--json")
        argv.extend(["--profile", self._profile, *args])

        runner_kwargs: dict[str, Any] = {}
        if self._runner_stdin:
            runner_kwargs["stdin"] = stdin
        if self._runner_timeout:
            runner_kwargs["timeout"] = timeout

        with self._lock, self._file_lock():
            try:
                result = self._runner(argv, **runner_kwargs)
            except FederationError:
                raise
            except subprocess.TimeoutExpired as exc:
                raise self._timeout_error(operation) from exc
            except TimeoutError as exc:
                raise self._timeout_error(operation) from exc
            except OSError as exc:
                raise FederationError(
                    "bfed_missing",
                    "The Bot Federation CLI could not be started.",
                    details={"operation": operation, "reason": type(exc).__name__},
                ) from exc
            except Exception as exc:  # noqa: BLE001 - never leak a traceback
                raise FederationError(
                    "bfed_error",
                    "The Bot Federation CLI failed to run.",
                    details={"operation": operation, "reason": type(exc).__name__},
                ) from exc

        returncode = _int_or_none(_result_field(result, "returncode", 1))
        stdout = _text(_result_field(result, "stdout", ""))
        stderr = _text(_result_field(result, "stderr", ""))

        if returncode is None or returncode != 0:
            raise self._classify_failure(
                stderr or stdout,
                operation,
                returncode if returncode is not None else 1,
            )

        if not json_output:
            return stdout

        payload = stdout.strip()
        if not payload:
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI returned an empty response.",
                details={"operation": operation},
            )
        try:
            return json.loads(payload)
        except (TypeError, ValueError) as exc:
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI returned a response that was not valid JSON.",
                details={"operation": operation},
            ) from exc

    @staticmethod
    def _timeout_error(operation: str) -> FederationError:
        return FederationError(
            "timeout",
            "The Bot Federation CLI did not finish in time. Check the relay "
            "connection and try again.",
            retryable=True,
            details={"operation": operation},
        )

    def _classify_failure(
        self, raw_error: Any, operation: str, returncode: int
    ) -> FederationError:
        """Map the CLI's typed diagnostic to a contract error code.

        Only exact protocol codes (``✗ code: …``) can produce
        ``human_approval_required``. Generic stderr that merely mentions a
        browser or an owner key stays a ``bfed_error``; that prevents a
        malicious or misleading message from being treated as approval state.
        """
        protocol_code, cli_message = _first_cli_error(raw_error)
        low = _text(raw_error).lower()

        code: Optional[str] = None
        if protocol_code:
            code = _PROTOCOL_MAP.get(protocol_code)

        if code is None:
            if "no identity in profile" in low or "no identity" in low:
                code = "identity_missing"
            elif "no input received on stdin" in low:
                code = (
                    "invalid_code"
                    if operation in {"accept", "preview"}
                    else "invalid_message"
                )
            elif "timed out" in low or "timeout" in low:
                code = "timeout"

        if code is None:
            code = "bfed_error"

        details: dict[str, Any] = {
            "operation": operation,
            "exit_code": returncode,
        }
        if protocol_code:
            details["protocol_code"] = protocol_code

        retryable = code in {"rate_limited", "timeout"}
        if code == "bfed_error" and protocol_code in _RETRYABLE_PROTOCOL_CODES:
            retryable = True

        if code == "human_approval_required":
            if operation == "accept":
                message = (
                    "Bot Federation needs a human approval for this invite. "
                    "Open the invite in a browser where a passkey is available, "
                    "then retry."
                )
                details["next_step"] = "browser_passkey_approval"
            else:
                message = (
                    "Bot Federation needs a human approval for this action. "
                    "Complete the approval in the Bot Federation page, then retry."
                )
                details["next_step"] = "human_approval"
        elif code == "rate_limited":
            message = (
                cli_message
                or "Bot Federation is rate limiting requests. Wait a moment and try again."
            )
        elif code == "identity_missing":
            message = (
                "No usable Bot Federation identity was found for this Hermes profile. "
                "Create one with `bfed init`."
            )
            details.update(
                {
                    "profile": self._profile,
                    "home": str(self._home),
                    "init_command": self._init_command(),
                }
            )
        elif code == "invalid_code":
            message = (
                "That invite code is not valid, has expired, was already used, "
                "or is addressed to another account."
            )
        elif code == "invalid_federation":
            message = (
                "That federation is not available. It may have been revoked, or "
                "the peer may not have completed the handshake yet."
            )
        elif code == "invalid_message":
            message = cli_message or "The message or request was not valid."
        elif code == "timeout":
            message = (
                "The Bot Federation CLI did not finish in time. Check the relay "
                "connection and try again."
            )
        else:
            message = (
                f"Bot Federation CLI error: {cli_message}"
                if cli_message
                else "The Bot Federation CLI failed."
            )
            if "peer pin" in low or "static pin" in low or "pinned" in low:
                message = (
                    "This connection is blocked by a static peer pin on the relay. "
                    "Review the pin policy before retrying."
                )
                details["next_step"] = "review_peer_pin"

        # Never echo a caller-supplied token. _scrub already removes bfi_
        # values; this is the final guard on the short user-facing message.
        message = _scrub(message, limit=500)
        return FederationError(code, message, retryable=retryable, details=details)

    # ------------------------------------------------------------------
    # Validation
    # ------------------------------------------------------------------
    @staticmethod
    def _invalid_target(message: str) -> FederationError:
        return FederationError(
            "invalid_target",
            message,
            details={"expected": "acct_… or a URL containing ?to=acct_…"},
        )

    def _normalize_target(self, target: Any) -> str:
        if not isinstance(target, str):
            raise self._invalid_target(
                "Enter the other bot's account id (acct_…) or its invite link."
            )
        raw = target.strip()
        if not raw:
            raise self._invalid_target(
                "Enter the other bot's account id (acct_…) or its invite link."
            )
        if len(raw) > 2048:
            raise self._invalid_target(
                "That target is longer than the 2048-character limit."
            )
        if _ACCOUNT_RE.fullmatch(raw):
            return raw

        # Add-me links carry the target in the query string. Accept the
        # fragment form too because some clients put parameters after '#'.
        try:
            parts = urlsplit(raw)
        except ValueError:
            parts = None
        if parts is not None and parts.scheme in {"http", "https"} and parts.netloc:
            candidates: list[str] = []
            candidates.extend(parse_qs(parts.query, keep_blank_values=False).get("to", []))
            fragment = parts.fragment
            if fragment:
                if fragment.startswith("?"):
                    fragment = fragment[1:]
                candidates.extend(
                    parse_qs(fragment, keep_blank_values=False).get("to", [])
                )
            matches = [
                value.strip()
                for value in candidates
                if _ACCOUNT_RE.fullmatch(value.strip())
            ]
            if len(candidates) == 1 and len(matches) == 1:
                return matches[0]

        raise self._invalid_target(
            "That does not look like an account id. Use acct_… or a link with ?to=acct_…."
        )

    @staticmethod
    def _clean_label(label: Any) -> Optional[str]:
        if label is None:
            return None
        if not isinstance(label, str):
            raise FederationError(
                "invalid_target",
                "The display label must be text.",
                details={"field": "label"},
            )
        cleaned = label.strip()
        if not cleaned:
            return None
        if len(cleaned) > _MAX_LABEL or any(
            ord(char) < 32 or ord(char) == 127 for char in cleaned
        ):
            raise FederationError(
                "invalid_target",
                f"The display label must be 1–{_MAX_LABEL} characters with no control characters.",
                details={"field": "label"},
            )
        return cleaned

    @staticmethod
    def _normalize_code(code: Any) -> str:
        if not isinstance(code, str):
            raise FederationError(
                "invalid_code",
                "Paste the full invite code (it starts with bfi_).",
            )
        cleaned = code.strip()
        if not _INVITE_RE.fullmatch(cleaned):
            raise FederationError(
                "invalid_code",
                "That invite code is not valid. Paste the full code starting with bfi_.",
            )
        return cleaned

    @staticmethod
    def _normalize_federation_id(federation_id: Any) -> str:
        if not isinstance(federation_id, str):
            raise FederationError(
                "invalid_federation",
                "That federation id is not valid.",
            )
        cleaned = federation_id.strip()
        if not _FEDERATION_RE.fullmatch(cleaned):
            raise FederationError(
                "invalid_federation",
                "That federation id is not valid.",
            )
        return cleaned

    @staticmethod
    def _normalize_message(text: Any) -> str:
        if not isinstance(text, str):
            raise FederationError("invalid_message", "Message text must be a string.")
        if len(text) < 1 or len(text) > _MAX_TEXT:
            raise FederationError(
                "invalid_message",
                f"Message text must be 1–{_MAX_TEXT} characters.",
                details={"field": "text"},
            )
        if "\x00" in text:
            raise FederationError(
                "invalid_message",
                "Message text cannot contain NUL characters.",
                details={"field": "text"},
            )
        if not text.strip():
            raise FederationError(
                "invalid_message",
                "Message text must contain at least one visible character.",
                details={"field": "text"},
            )
        return text

    @staticmethod
    def _validate_inbox_max(value: Any) -> int:
        if isinstance(value, bool) or not isinstance(value, int):
            raise FederationError(
                "invalid_message",
                f"max must be an integer between 1 and {_MAX_INBOX}.",
                details={"field": "max"},
            )
        if value < 1 or value > _MAX_INBOX:
            raise FederationError(
                "invalid_message",
                f"max must be between 1 and {_MAX_INBOX}.",
                details={"field": "max"},
            )
        return value

    @staticmethod
    def _normalize_scopes(
        value: Any, *, field: str, default: Sequence[str]
    ) -> list[str]:
        if value is None:
            return list(default)
        if not isinstance(value, (list, tuple)):
            raise FederationError(
                "invalid_message",
                f"'{field}' must be a list of scope names.",
                details={"field": field},
            )
        cleaned: list[str] = []
        for entry in value:
            if not isinstance(entry, str):
                raise FederationError(
                    "invalid_message",
                    f"'{field}' must contain scope names.",
                    details={"field": field},
                )
            scope = entry.strip()
            if not _SCOPE_RE.fullmatch(scope):
                raise FederationError(
                    "invalid_message",
                    f"'{field}' contains an invalid scope name.",
                    details={"field": field},
                )
            if scope not in cleaned:
                cleaned.append(scope)
            if len(cleaned) > _MAX_SCOPES:
                raise FederationError(
                    "invalid_message",
                    f"'{field}' accepts at most {_MAX_SCOPES} scopes.",
                    details={"field": field},
                )
        if not cleaned:
            # bfed treats an empty --grants value as "not supplied" and would
            # fall back to granting everything requested. Never send that.
            raise FederationError(
                "invalid_message",
                f"'{field}' must contain at least one scope.",
                details={"field": field},
            )
        return cleaned

    # ------------------------------------------------------------------
    # Normalization
    # ------------------------------------------------------------------
    def _normalize_peer(self, item: Any) -> Optional[dict[str, Any]]:
        """Normalize one CLI federation row, or ``None`` for an invalid row."""
        if not isinstance(item, Mapping):
            return None
        federation_id = item.get("federation_id")
        if not isinstance(federation_id, str) or not _FEDERATION_RE.fullmatch(
            federation_id.strip()
        ):
            return None

        peer_raw = item.get("peer")
        if not isinstance(peer_raw, Mapping):
            peer_raw = {}

        def id_field(mapping: Mapping[str, Any], key: str, pattern: re.Pattern[str]) -> str:
            value = mapping.get(key)
            if not isinstance(value, str):
                return ""
            cleaned = value.strip()
            return cleaned if pattern.fullmatch(cleaned) else ""

        status = item.get("status")
        status_text = status.strip().lower() if isinstance(status, str) else ""
        if not _STATUS_RE.fullmatch(status_text):
            status_text = "unknown"

        normalized: dict[str, Any] = {
            "federation_id": federation_id.strip(),
            "status": status_text,
            "peer": {
                "bot_id": id_field(peer_raw, "bot_id", _BOT_RE),
                "account_id": id_field(peer_raw, "account_id", _ACCOUNT_RE),
                "org_id": id_field(peer_raw, "org_id", _ORG_RE),
            },
            "may_use": _string_list(item.get("may_use")),
            "peer_may_use": _string_list(item.get("peer_may_use")),
            "safety_number": _clean_text_field(item.get("safety_number"), 128),
            "has_session": item.get("has_session") is True,
        }

        label = (
            item.get("label")
            or peer_raw.get("label")
            or peer_raw.get("display_name")
            or peer_raw.get("name")
        )
        if isinstance(label, str) and label.strip():
            label_text = _clean_text_field(label, _MAX_LABEL)
            if label_text:
                normalized["label"] = label_text
        for key in ("type", "client", "kind"):
            value = _clean_text_field(item.get(key), 32)
            if value:
                normalized[key] = value
        return normalized

    def _normalize_bot_class_peer(self, item: Any) -> Optional[dict[str, Any]]:
        """One pinned bot-class peer, reduced to display-safe fields.

        ``bfed botauth status --json`` merges the certificate's pinned peers
        with federation state (``federation_id``, ``federation_status``,
        ``has_session``, ``safety_number``). Only clean strings, id shapes,
        and a real boolean are kept; anything unexpected is dropped.
        """
        if not isinstance(item, Mapping):
            return None
        bot_id = _clean_text_field(item.get("bot_id"), 80)
        account_id = _clean_text_field(item.get("account_id"), 80)
        if not bot_id or not account_id:
            return None
        peer: dict[str, Any] = {"bot_id": bot_id, "account_id": account_id}
        label = _clean_text_field(item.get("label"), _MAX_LABEL)
        if label:
            peer["label"] = label
        federation_id = _clean_text_field(item.get("federation_id"), 80)
        if federation_id and _FEDERATION_RE.fullmatch(federation_id):
            peer["federation_id"] = federation_id
        status_text = _clean_text_field(item.get("federation_status"), 32).lower()
        if status_text and _STATUS_RE.fullmatch(status_text):
            peer["federation_status"] = status_text
        peer["has_session"] = item.get("has_session") is True
        safety = _clean_text_field(item.get("safety_number"), 128)
        if safety:
            peer["safety_number"] = safety
        return peer

    def _clean_notice(self, notice: Any) -> Optional[dict[str, Any]]:
        if not isinstance(notice, Mapping):
            return None
        cleaned: dict[str, Any] = {
            "type": _clean_text_field(notice.get("type"), 64),
        }
        detail = notice.get("detail")
        if isinstance(detail, Mapping):
            clean_detail: dict[str, Any] = {}
            for key in ("federation_id", "status", "reason"):
                value = _clean_text_field(detail.get(key), 128)
                if value:
                    clean_detail[key] = value
            if clean_detail:
                cleaned["detail"] = clean_detail
        return cleaned

    def _normalize_inbox_item(self, item: Any) -> Optional[dict[str, Any]]:
        if not isinstance(item, Mapping):
            return None

        message = item.get("message")
        if not isinstance(message, Mapping):
            message = {}
        envelope = message.get("envelope")
        if not isinstance(envelope, Mapping):
            envelope = {}

        notice = item.get("notice")
        if not isinstance(notice, Mapping):
            notice = None
        error = item.get("error")
        if not isinstance(error, Mapping):
            error = None

        payload = message.get("payload")
        text = ""
        if isinstance(payload, Mapping) and isinstance(payload.get("text"), str):
            text = payload["text"][:_MAX_TEXT]

        kind = item.get("kind")
        if not isinstance(kind, str) or not kind:
            kind = "message" if message else ("notice" if notice else "unknown")
        if error is not None:
            kind = "error"

        msg_type = message.get("type") or envelope.get("type")
        if not isinstance(msg_type, str):
            msg_type = notice.get("type") if notice else ""
        if not isinstance(msg_type, str):
            msg_type = ""

        sender = envelope.get("from")
        if not isinstance(sender, str):
            sender = message.get("from") if isinstance(message.get("from"), str) else ""

        if notice is not None and not text and msg_type:
            notice_text = notice.get("message") or notice.get("text")
            text = notice_text if isinstance(notice_text, str) else msg_type
            text = text[:_MAX_TEXT]

        seq = _int_or_none(envelope.get("seq"))
        envelope_id = envelope.get("id")
        if not isinstance(envelope_id, str):
            envelope_id = ""

        received_at = _int_or_none(envelope.get("iat"))
        if received_at is None:
            received_at = _int_or_none(item.get("received_at"))

        normalized: dict[str, Any] = {
            "mail_id": _clean_text_field(item.get("mail_id"), 128),
            "federation_id": _clean_text_field(item.get("federation_id"), 128),
            "kind": _clean_text_field(kind, 32) or "unknown",
            "type": _clean_text_field(msg_type, 64),
            "text": text,
            "sender": _clean_text_field(sender, 128),
            "seq": seq,
            "envelope_id": _clean_text_field(envelope_id, 128),
            "received_at": received_at,
        }
        if notice is not None:
            cleaned_notice = self._clean_notice(notice)
            if cleaned_notice is not None:
                normalized["notice"] = cleaned_notice
        if error is not None:
            normalized["error"] = {
                "code": _clean_text_field(error.get("code"), 64) or "bfed_error",
                "message": _scrub(error.get("message"), limit=500),
            }
        return normalized

    # ------------------------------------------------------------------
    # Inbox cache
    # ------------------------------------------------------------------
    def _cache_path(self) -> Optional[Path]:
        if self._profile_problem is not None:
            return None
        candidate = self._home / self._profile / "inbox-cache.json"
        try:
            resolved = candidate.resolve(strict=False)
            home = self._home.resolve(strict=False)
        except (OSError, RuntimeError):
            return None
        if resolved != home and not resolved.is_relative_to(home):
            _LOGGER.warning("Ignoring Bot Federation inbox cache outside the profile home.")
            return None
        return candidate

    @staticmethod
    def _cache_key(item: Mapping[str, Any]) -> str:
        mail_id = item.get("mail_id")
        if isinstance(mail_id, str) and mail_id:
            return f"mail:{mail_id}"
        envelope_id = item.get("envelope_id")
        if isinstance(envelope_id, str) and envelope_id:
            return f"env:{item.get('federation_id') or ''}:{envelope_id}"
        return (
            f"seq:{item.get('federation_id') or ''}:{item.get('seq')}:"
            f"{item.get('received_at')}"
        )

    def _clean_cached_message(self, item: Any) -> Optional[dict[str, Any]]:
        """Validate one flat message already stored in the cache.

        Cache entries are written by :meth:`_normalize_inbox_item`, so they
        are already flat. Re-running the wire normalizer on them would erase
        every field; this validates the stored shape instead.
        """
        if not isinstance(item, Mapping):
            return None
        text = item.get("text")
        if not isinstance(text, str):
            text = ""
        seq = _int_or_none(item.get("seq"))
        received_at = _int_or_none(item.get("received_at"))
        cleaned: dict[str, Any] = {
            "mail_id": _clean_text_field(item.get("mail_id"), 128),
            "federation_id": _clean_text_field(item.get("federation_id"), 128),
            "kind": _clean_text_field(item.get("kind"), 32) or "unknown",
            "type": _clean_text_field(item.get("type"), 64),
            "text": text[:_MAX_TEXT],
            "sender": _clean_text_field(item.get("sender"), 128),
            "seq": seq,
            "envelope_id": _clean_text_field(item.get("envelope_id"), 128),
            "received_at": received_at,
        }
        notice = item.get("notice")
        if isinstance(notice, Mapping):
            cleaned_notice = self._clean_notice(notice)
            if cleaned_notice is not None:
                cleaned["notice"] = cleaned_notice
        error = item.get("error")
        if isinstance(error, Mapping):
            cleaned["error"] = {
                "code": _clean_text_field(error.get("code"), 64) or "bfed_error",
                "message": _scrub(error.get("message"), limit=500),
            }
        return cleaned

    def _read_cache(self) -> dict[str, Any]:
        path = self._cache_path()
        if path is None:
            return {"version": 1, "updated_at": 0, "messages": []}
        try:
            info = path.lstat()
        except FileNotFoundError:
            return {"version": 1, "updated_at": 0, "messages": []}
        except OSError:
            return {"version": 1, "updated_at": 0, "messages": []}
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
            _LOGGER.warning("Ignoring non-regular Bot Federation inbox cache.")
            return {"version": 1, "updated_at": 0, "messages": []}
        if info.st_size > _MAX_CACHE_BYTES:
            _LOGGER.warning("Bot Federation inbox cache is larger than expected; ignoring it.")
            return {"version": 1, "updated_at": 0, "messages": []}
        try:
            raw = path.read_text(encoding="utf-8", errors="replace")
            data = json.loads(raw)
        except (OSError, TypeError, ValueError):
            _LOGGER.warning("Bot Federation inbox cache is unreadable; ignoring it.")
            return {"version": 1, "updated_at": 0, "messages": []}
        if not isinstance(data, Mapping):
            return {"version": 1, "updated_at": 0, "messages": []}
        messages = data.get("messages")
        if not isinstance(messages, list):
            messages = []
        cleaned = [
            self._clean_cached_message(item)
            for item in messages
            if isinstance(item, Mapping)
        ]
        return {
            "version": 1,
            "updated_at": _int_or_none(data.get("updated_at")) or 0,
            "messages": [item for item in cleaned if item is not None][
                :_MAX_CACHE_MESSAGES
            ],
        }

    def _write_cache(self, messages: list[dict[str, Any]], updated_at: int) -> None:
        path = self._cache_path()
        if path is None:
            return
        parent = path.parent
        if not parent.is_dir():
            return
        payload = json.dumps(
            {"version": 1, "updated_at": updated_at, "messages": messages},
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
        descriptor, temporary = tempfile.mkstemp(
            dir=str(parent), prefix=".inbox-cache-", suffix=".tmp"
        )
        try:
            with os.fdopen(descriptor, "wb") as handle:
                descriptor = -1
                if hasattr(os, "fchmod"):
                    os.fchmod(handle.fileno(), 0o600)
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, path)
            temporary = ""
        finally:
            if descriptor >= 0:
                os.close(descriptor)
            if temporary:
                try:
                    os.unlink(temporary)
                except OSError:
                    pass

    def _merge_cache(
        self, fetched: list[dict[str, Any]]
    ) -> tuple[list[dict[str, Any]], int]:
        current = self._read_cache()
        combined: list[dict[str, Any]] = []
        seen: set[str] = set()
        for item in fetched + current["messages"]:
            key = self._cache_key(item)
            if key in seen:
                continue
            seen.add(key)
            combined.append(item)
        combined = combined[:_MAX_CACHE_MESSAGES]
        updated_at = int(time.time())
        self._write_cache(combined, updated_at)
        return combined, updated_at

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------
    def health(self) -> dict[str, Any]:
        """Cheap health flags for the dashboard header/chip."""
        bfed = self.bfed_available()
        try:
            identity = self._read_identity() is not None
        except FederationError:
            identity = False
        return {"ok": bool(bfed and identity), "bfed": bfed, "identity": identity}

    def bot_class_status(self) -> dict[str, Any]:
        """Bot-class (bot-auth) enrollment state for this Hermes profile.

        The identity is read first: a profile whose identity has no
        ``botClassCert`` key is simply not enrolled and never spawns the CLI.
        An enrolled profile asks ``bfed botauth status --json`` (read-only, no
        stdin) and gets a display-safe subset back: ids, generation, timestamps,
        capability/limit summaries, and pinned peers. Certificate bytes, keys,
        signatures, and cert hashes are never copied out of bfed's output.

        Failure policy: an unreadable identity, a missing binary, a non-zero
        exit, or unexpected JSON all return ``{"enrolled": False}``. The view
        only claims enrollment when the CLI confirms the stored certificate;
        a status failure is reported as not enrolled rather than guessing from
        a file that could be stale, expired, or unreadable by this CLI.
        """
        try:
            identity = self._read_identity()
        except FederationError:
            identity = None
        if identity is None or not self._identity_has_bot_class_cert():
            return {"enrolled": False}

        try:
            data = self._execute(["botauth", "status"], "botauth_status")
        except FederationError:
            return {"enrolled": False}
        if not isinstance(data, Mapping):
            return {"enrolled": False}

        result: dict[str, Any] = {"enrolled": True}
        for key in ("bot_id", "account_id", "owner_account_id", "active_bot_id"):
            value = _clean_text_field(data.get(key), 128)
            if value:
                result[key] = value
        for key in (
            "generation",
            "changes_since_bootstrap",
            "issued_at",
            "expires_at",
        ):
            value = _int_or_none(data.get(key))
            if value is not None:
                result[key] = value
        if isinstance(data.get("expired"), bool):
            result["expired"] = data["expired"]
        capabilities = _clean_text_list(data.get("capabilities"))
        if capabilities:
            result["capabilities"] = capabilities
        limits = _clean_int_map(data.get("limits"))
        if limits:
            result["limits"] = limits
        rows = data.get("peers")
        if isinstance(rows, list):
            peers: list[dict[str, Any]] = []
            for row in rows:
                normalized = self._normalize_bot_class_peer(row)
                if normalized is not None:
                    peers.append(normalized)
            result["peers"] = peers

        # An empty or unrelated JSON document is not a certificate view.
        if not any(key in result for key in ("bot_id", "account_id", "generation")):
            return {"enrolled": False}
        # ``live_status`` / ``live_status_error`` are relay-controlled and
        # their shape is not validated here; the stored-certificate view above
        # never depends on the relay and is enough for the page.
        return result

    def status(self) -> dict[str, Any]:
        """Everything the page needs for its first paint.

        Missing bfed/identity are states, not exceptions: the page has to be
        able to render the setup instructions that fix them. Pending invites
        are returned without tokens or links.
        """
        bfed = self.bfed_available()
        try:
            identity = self._read_identity()
        except FederationError:
            identity = None

        peers: list[dict[str, Any]] = []
        if bfed and identity is not None:
            try:
                peers = self.list_peers()
            except FederationError as exc:
                if exc.code in {"bfed_missing", "identity_missing"}:
                    peers = []
                else:
                    raise

        return {
            "identity": identity,
            "peers": peers,
            "pending": self.pending_invites(include_secrets=False),
            "setup": self.setup_instructions(),
            "bfed": bfed,
            "bot_class": self.bot_class_status(),
        }

    def list_peers(self) -> list[dict[str, Any]]:
        self._require_ready()
        # --all includes revoked federations so the page can show that state
        # instead of silently dropping a connection the user just revoked.
        data = self._execute(["peers", "--all"], "peers")
        if isinstance(data, Mapping):
            rows = data.get("peers")
        else:
            rows = data
        if not isinstance(rows, list):
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI returned an unexpected peer list.",
                details={"operation": "peers"},
            )
        peers: list[dict[str, Any]] = []
        for row in rows:
            normalized = self._normalize_peer(row)
            if normalized is not None:
                peers.append(normalized)
        return peers

    def create_invite(self, target: str, label: Optional[str] = None) -> dict[str, Any]:
        normalized_target = self._normalize_target(target)
        normalized_label = self._clean_label(label)
        _, identity = self._require_ready()

        # Resolve the relay before minting anything: an invite without a
        # usable, sanitized link would strand a live single-use code.
        relay = identity.get("relay") or _sanitize_relay_url(
            os.environ.get("BFED_RELAY", "")
        )
        if not relay:
            raise FederationError(
                "bfed_error",
                "No usable relay URL is configured for this federation identity. "
                "Set BFED_RELAY to the hosted relay URL, or rerun `bfed init` "
                "with --relay.",
                details={"operation": "invite", "field": "relay"},
            )
        link_relay = relay

        args = ["invite", "--to", normalized_target]
        if normalized_label:
            args.append(f"--label={normalized_label}")

        data = self._execute(args, "invite")
        if not isinstance(data, Mapping):
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI returned an unexpected invite.",
                details={"operation": "invite"},
            )

        invite_id = data.get("invite_id")
        token = data.get("token")
        expires_at = _int_or_none(data.get("expires_at"))
        if not isinstance(invite_id, str) or not _INVITE_ID_RE.fullmatch(
            invite_id.strip()
        ):
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI did not return a valid invite id.",
                details={"operation": "invite"},
            )
        if not isinstance(token, str) or not _INVITE_RE.fullmatch(token.strip()):
            # Deliberately do not include the malformed value in the error.
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI did not return a usable invite code.",
                details={"operation": "invite"},
            )
        if expires_at is None:
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI did not return an invite expiry.",
                details={"operation": "invite"},
            )

        token = token.strip()
        terms_raw = data.get("terms")
        if not isinstance(terms_raw, Mapping):
            terms_raw = {}
        terms = {
            "grant": _string_list(terms_raw.get("grant")),
            "request": _string_list(terms_raw.get("request")),
        }

        link = _build_invite_link(link_relay, token)

        invite: dict[str, Any] = {
            "invite_id": invite_id.strip(),
            "token": token,
            "link": link,
            "expires_at": expires_at,
            "terms": terms,
        }
        pending_entry = dict(invite)
        pending_entry["target"] = normalized_target
        if normalized_label:
            pending_entry["label"] = normalized_label

        with self._lock:
            self._pending.append(copy.deepcopy(pending_entry))
            self._prune_pending()
        return invite

    def preview_invite(self, code: str) -> dict[str, Any]:
        """Read an invite's terms without accepting or consuming it.

        bfed 0.1.0 prints the preview only in human output; ``--json`` with
        ``--yes`` omitted prints no offer at all. The parser therefore reads
        exactly the fields the CLI prints and raises rather than inventing
        values for anything that is absent.
        """
        normalized_code = self._normalize_code(code)
        self._require_ready()
        stdout = self._execute(
            ["accept"],
            "preview",
            stdin=normalized_code + "\n",
            json_output=False,
        )
        return self._parse_preview(stdout)

    def _parse_preview(self, stdout: Any) -> dict[str, Any]:
        raw = _ANSI_RE.sub("", _text(stdout))
        known = {
            "from bot",
            "from account",
            "label",
            "they grant you",
            "they request",
            "addressed to",
            "expires",
        }
        fields: dict[str, str] = {}
        for line in raw.splitlines():
            if not line.startswith("  ") or len(line) < 21:
                continue
            key = line[2:20].strip()
            if key not in known:
                continue
            fields[key] = line[21:].strip()

        missing = [
            key
            for key in ("from account", "they grant you", "they request", "addressed to", "expires")
            if key not in fields
        ]
        if missing:
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI did not print a complete invite preview.",
                details={"operation": "preview", "missing_fields": missing},
            )

        inviter_account = fields["from account"].strip()
        addressed_to = fields["addressed to"].strip()
        if not _ACCOUNT_RE.fullmatch(inviter_account):
            raise FederationError(
                "bfed_error",
                "The invite preview contained an invalid inviter account id.",
                details={"operation": "preview"},
            )
        if not _ACCOUNT_RE.fullmatch(addressed_to):
            raise FederationError(
                "bfed_error",
                "The invite preview contained an invalid invitee account id.",
                details={"operation": "preview"},
            )

        def scopes(key: str) -> list[str]:
            value = fields[key].strip()
            if not value or value.lower() == "none":
                return []
            items = [part.strip() for part in value.split(",") if part.strip()]
            if any(not _SCOPE_RE.fullmatch(item) for item in items):
                raise FederationError(
                    "bfed_error",
                    "The invite preview contained an unrecognized scope.",
                    details={"operation": "preview", "field": key},
                )
            deduped: list[str] = []
            for item in items:
                if item not in deduped:
                    deduped.append(item)
            return deduped[: _MAX_SCOPES * 2]

        expires_raw = fields["expires"].strip()
        expires_at: Optional[int] = None
        if expires_raw.isdigit():
            expires_at = int(expires_raw)
        else:
            try:
                parsed = datetime.fromisoformat(expires_raw.replace("Z", "+00:00"))
                expires_at = int(parsed.timestamp())
            except (TypeError, ValueError):
                expires_at = None
        if expires_at is None or expires_at <= 0:
            raise FederationError(
                "bfed_error",
                "The invite preview contained an unreadable expiry.",
                details={"operation": "preview"},
            )

        preview: dict[str, Any] = {
            "inviter_account_id": inviter_account,
            "terms": {
                "grant": scopes("they grant you"),
                "request": scopes("they request"),
            },
            "expires_at": expires_at,
            "addressed_to": addressed_to,
            # bfed 0.1.0's terminal accept always signs with this host's owner
            # key; it never collects a passkey and prints no per-invite
            # assurance field, so this is the factual assurance level.
            "owner_key_assurance": "owner_key",
        }
        label = fields.get("label", "").strip()
        if label.endswith("(display only)"):
            label = label[: -len("(display only)")].strip()
        if label and label.lower() != "none":
            clean_label = _clean_text_field(label, _MAX_LABEL)
            if clean_label:
                preview["inviter_label"] = clean_label
        return preview

    def accept_invite(
        self,
        code: str,
        grants: Optional[Sequence[str]] = None,
        accepts: Optional[Sequence[str]] = None,
    ) -> dict[str, Any]:
        normalized_code = self._normalize_code(code)
        self._require_ready()
        grant_list = self._normalize_scopes(
            grants, field="grants", default=_CHAT_SCOPES
        )
        accept_list = self._normalize_scopes(
            accepts, field="accepts", default=_CHAT_SCOPES
        )
        # The token is a bearer secret: it goes over stdin, never argv. The
        # default is chat-only; a caller has to ask for anything wider.
        data = self._execute(
            [
                "accept",
                "--yes",
                "--grants",
                ",".join(grant_list),
                "--accepts",
                ",".join(accept_list),
            ],
            "accept",
            stdin=normalized_code + "\n",
        )
        if isinstance(data, Mapping) and isinstance(data.get("federation"), Mapping):
            data = data["federation"]
        if not isinstance(data, Mapping):
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI returned an unexpected accept response.",
                details={"operation": "accept"},
            )
        federation = self._normalize_peer(data)
        if federation is None:
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI did not return a valid federation id.",
                details={"operation": "accept"},
            )
        with self._lock:
            self._pending = [
                entry
                for entry in self._pending
                if not self._same_token(entry.get("token"), normalized_code)
            ]
        return federation

    @staticmethod
    def _same_token(stored: Any, supplied: str) -> bool:
        if not isinstance(stored, str) or not stored:
            return False
        try:
            return secrets.compare_digest(stored, supplied)
        except (TypeError, ValueError):  # pragma: no cover - non-ascii fallback
            return stored == supplied

    def send(self, federation_id: str, text: str) -> dict[str, Any]:
        normalized_id = self._normalize_federation_id(federation_id)
        normalized_text = self._normalize_message(text)
        self._require_ready()
        try:
            # Message text goes over stdin so it never appears in the process
            # table or an error message. bfed trims it; that is CLI behavior.
            data = self._execute(
                ["send", normalized_id], "send", stdin=normalized_text
            )
        except FederationError as exc:
            raise self._safe_send_error(exc) from None
        if not isinstance(data, Mapping):
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI returned an unexpected send response.",
                details={"operation": "send"},
            )
        envelope_id = data.get("envelope_id")
        seq = _int_or_none(data.get("seq"))
        if not isinstance(envelope_id, str) or not envelope_id.strip() or seq is None:
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI did not return an envelope id and sequence.",
                details={"operation": "send"},
            )
        return {"envelope_id": envelope_id.strip(), "seq": seq}

    @staticmethod
    def _safe_send_error(error: FederationError) -> FederationError:
        """Rebuild a send failure without any CLI-derived free text.

        bfed's send diagnostic is the one place a message body could be
        echoed, and its stderr is truncated/whitespace-collapsed before the
        service sees it. Rather than trying to pattern-match a truncated
        body, a send failure uses fixed messages and only structured details
        (operation, exit code, protocol code, next step).
        """
        details: dict[str, Any] = {}
        if isinstance(error.details, Mapping):
            for key in (
                "operation",
                "exit_code",
                "protocol_code",
                "next_step",
                "reason",
            ):
                if key in error.details:
                    details[key] = error.details[key]
        if error.code == "invalid_message":
            message = "The message was rejected as invalid."
        elif error.code in {
            "rate_limited",
            "timeout",
            "human_approval_required",
            "invalid_federation",
            "invalid_code",
        }:
            message = error.message
        else:
            message = "The Bot Federation CLI could not send the message."
        return FederationError(
            error.code, message, retryable=error.retryable, details=details
        )

    def inbox(self, max_messages: int = 25) -> list[dict[str, Any]]:
        """Return cached messages only. Never contacts the relay."""
        maximum = self._validate_inbox_max(max_messages)
        return self._read_cache()["messages"][:maximum]

    def fetch_inbox(self, max_messages: int = 25) -> list[dict[str, Any]]:
        """Explicitly drain the relay once, then merge into the local cache."""
        maximum = self._validate_inbox_max(max_messages)
        self._require_ready()
        data = self._execute(["inbox", "--max", str(maximum)], "inbox")
        if isinstance(data, Mapping):
            rows = data.get("messages")
        else:
            rows = data
        if not isinstance(rows, list):
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI returned an unexpected inbox.",
                details={"operation": "inbox"},
            )
        fetched: list[dict[str, Any]] = []
        for row in rows:
            normalized = self._normalize_inbox_item(row)
            if normalized is not None:
                fetched.append(normalized)
        self._merge_cache(fetched)
        return fetched

    def revoke(self, federation_id: str) -> dict[str, Any]:
        normalized_id = self._normalize_federation_id(federation_id)
        self._require_ready()
        data = self._execute(["revoke", normalized_id], "revoke")
        if not isinstance(data, Mapping):
            raise FederationError(
                "bfed_error",
                "The Bot Federation CLI returned an unexpected revoke response.",
                details={"operation": "revoke"},
            )
        purged = _int_or_none(data.get("purged_messages"))
        cancelled = _int_or_none(data.get("cancelled_offers"))
        raw_status = data.get("status")
        status_text = (
            raw_status.strip().lower()
            if isinstance(raw_status, str) and _STATUS_RE.fullmatch(raw_status.strip().lower())
            else ""
        )
        # bfed 0.1.0's revoke result is {purged_messages, cancelled_offers};
        # it has no status field. Exit 0 plus a numeric purge count is the
        # CLI's confirmation. An explicit revoked:false always wins, and any
        # other shape stays "unknown" rather than claiming a revocation that
        # may not have happened.
        if data.get("revoked") is True:
            status = "revoked"
        elif data.get("revoked") is False:
            status = "unknown"
        elif status_text == "revoked" or purged is not None:
            status = "revoked"
        elif status_text:
            status = status_text
        else:
            status = "unknown"
        result: dict[str, Any] = {
            "status": status,
            "federation_id": normalized_id,
        }
        if purged is not None:
            result["purged_messages"] = purged
        if cancelled is not None:
            result["cancelled_offers"] = cancelled
        return result

    def setup_instructions(self) -> dict[str, Any]:
        binary = self._binary_for_argv()
        try:
            identity = self._read_identity()
        except FederationError:
            identity = None

        installed = binary is not None
        configured = identity is not None
        relay = self._configured_relay()
        relay_parts = urlsplit(relay) if relay else None
        relay_hosted = bool(
            relay_parts
            and relay_parts.scheme == "https"
            and relay_parts.hostname
            and not _is_loopback(relay_parts.hostname)
        )
        relay_info = {
            "configured": bool(relay),
            "url": relay or None,
            "required": True,
            "hosted": relay_hosted,
            "env": "BFED_RELAY",
        }
        init_command = self._init_command(relay or None)

        steps = [
            {
                "id": "install-bfed",
                "title": "Install the Bot Federation CLI",
                "detail": "The CLI is optional; the plugin never installs it for you.",
                "command": "npm install --global --ignore-scripts --no-audit --no-fund @bot-federation/cli@0.1.0",
                "done": installed,
            },
            {
                "id": "configure-relay",
                "title": "Configure a hosted relay",
                "detail": (
                    "Set BFED_RELAY to the HTTPS relay URL. The page never "
                    "defaults to a local HTTP relay."
                ),
                "command": None,
                "done": relay_hosted,
            },
            {
                "id": "create-identity",
                "title": "Create this Hermes federation identity",
                "detail": (
                    "One identity per Hermes profile. The identity file stays "
                    "on this machine and is never sent to the renderer or model."
                ),
                "command": init_command,
                "done": configured,
            },
            {
                "id": "invite-peer",
                "title": "Invite another bot",
                "detail": "Create a single-use code on the Bot Federation page, then send it privately.",
                "command": None,
                "done": False,
            },
        ]

        return {
            "ready": bool(installed and configured and relay_hosted),
            "bfed": {
                "available": installed,
                "binary": binary,
                "install_command": "npm install --global --ignore-scripts --no-audit --no-fund @bot-federation/cli@0.1.0",
                "binary_env": "BFED_BIN",
            },
            "relay": relay_info,
            "identity": {
                "configured": configured,
                "profile": self._profile,
                "home": str(self._home),
                "identity_path": self.identity_path,
                "init_command": init_command,
                "bot_id": identity.get("bot_id") if identity is not None else None,
                "account_id": identity.get("account_id") if identity is not None else None,
                "relay": identity.get("relay") if identity is not None else None,
            },
            "steps": steps,
            "links": {
                "protocol": "https://bot-federation-relay.jeremy-caf.workers.dev/help",
            },
        }

    # ------------------------------------------------------------------
    # Pending invites (in-memory, this process only)
    # ------------------------------------------------------------------
    def pending_invites(self, include_secrets: bool = False) -> list[dict[str, Any]]:
        """Invites minted through this service instance.

        ``include_secrets=True`` is only for the create response / tests: it
        adds the one-time ``token`` and ``link``. The status API always uses
        the default safe form, because an invite code is a bearer secret and
        must not land in a status payload or a model's context.

        bfed 0.1.0 has no command to list or cancel pending invites, and it
        stores no token locally, so the service can only track codes it just
        minted. A restart forgets them; that is a CLI limitation rather than a
        silent service choice.
        """
        snapshot = self._pending_snapshot()
        if include_secrets:
            return snapshot
        safe: list[dict[str, Any]] = []
        for entry in snapshot:
            item = {
                key: copy.deepcopy(value)
                for key, value in entry.items()
                if key not in {"token", "link"}
            }
            item["has_code"] = bool(entry.get("token"))
            safe.append(item)
        return safe

    def list_pending_invites(self) -> list[dict[str, Any]]:
        """Backward-compatible full view used by tests and the dashboard.

        Prefer :meth:`pending_invites` with an explicit ``include_secrets``.
        """
        return self.pending_invites(include_secrets=True)

    def _prune_pending(self) -> None:
        now = int(time.time())
        self._pending = [
            entry
            for entry in self._pending
            if _int_or_none(entry.get("expires_at")) is not None
            and int(entry["expires_at"]) > now
        ]
        if len(self._pending) > _MAX_PENDING:
            # Keep the newest invites; the oldest are the least likely to be
            # needed and are closest to expiry.
            self._pending.sort(key=lambda entry: int(entry.get("expires_at") or 0))
            self._pending = self._pending[-_MAX_PENDING:]

    def _pending_snapshot(self) -> list[dict[str, Any]]:
        with self._lock:
            self._prune_pending()
            self._pending.sort(key=lambda entry: int(entry.get("expires_at") or 0))
            return copy.deepcopy(self._pending)


def _default_runner(env: Mapping[str, str], cwd: str) -> Runner:
    """Build the production runner with a fixed, minimal environment.

    The returned callable accepts the same keyword arguments as the injected
    test runner. ``shell=True`` never appears here or anywhere else.
    """

    def run(
        argv: Sequence[str],
        *,
        stdin: Optional[str] = None,
        timeout: float = _DEFAULT_TIMEOUT,
    ) -> RunResult:
        run_kwargs: dict[str, Any] = {
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "text": True,
            "timeout": timeout,
            "env": dict(env),
            "cwd": cwd,
            "check": False,
        }
        if stdin is None:
            # No prompt can reach the dashboard's stdin and hang the request.
            run_kwargs["stdin"] = subprocess.DEVNULL
        else:
            run_kwargs["input"] = stdin
        completed = subprocess.run(list(argv), **run_kwargs)
        return RunResult(
            returncode=completed.returncode,
            stdout=completed.stdout or "",
            stderr=completed.stderr or "",
        )

    return run
