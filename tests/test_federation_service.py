"""Unit tests for the Bot Federation service, plugin API, and agent tools.

Everything here runs offline: the CLI is replaced by an injected fake runner,
and every identity/relay value is local fixture data. Run with:

    cd "$(git rev-parse --show-toplevel)"
    python3 -m unittest discover -s tests -p 'test_federation_service.py' -v
"""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
DASHBOARD = ROOT / "dashboard"
if str(DASHBOARD) not in sys.path:
    sys.path.insert(0, str(DASHBOARD))

import federation_service as fed  # noqa: E402

sys.path.insert(0, str(ROOT))
import plugin_api as api  # noqa: E402  (loaded beside federation_service.py)
import tools as tools_module  # noqa: E402

TOKEN = "bfi_" + "A1b2C3d4E5f6G7h8I9j0K1l2Mn"
ACCOUNT = "acct_waa2wvnome42"
FED = "fed_v2yhagox36vzvbpg6pclv4d3ky"
PEER = {
    "bot_id": "bot_hhsw4lhgpjzrdxsggckbkg32ai",
    "account_id": ACCOUNT,
    "org_id": "org_o2zjrbjch4o4tgux56vx33c3j4",
}
SAFETY = "cfde-oyda-litl-3mn7-nfgj-kwai-mcx4-apyp"
PRIVATE_MARKER = "PRIVATE-KEY-MUST-NOT-ESCAPE"


class FakeRunner:
    """Deterministic bfed replacement with call recording."""

    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def __call__(self, argv, *, stdin=None, timeout=None):
        self.calls.append({"argv": list(argv), "stdin": stdin, "timeout": timeout})
        if not self.responses:
            raise AssertionError(f"unexpected bfed call: {argv!r}")
        response = self.responses.pop(0)
        if isinstance(response, BaseException):
            raise response
        return response


def ok(payload):
    return fed.RunResult(0, json.dumps(payload), "")


def fail(stderr, code=2):
    return fed.RunResult(code, "", stderr)


def kv(key, value):
    # Exact bfed 0.1.0 ui.keyValue layout: two spaces, key padded to 18,
    # one space, value.
    return f"  {key:<18} {value}"


def preview_text(
    *,
    bot="bot_hhsw4lhgpjzrdxsggckbkg32ai",
    inviter="acct_waa2wvnome42",
    label="Jim DeLong's Hermes",
    grant="chat.send, chat.receive",
    request="chat.send, chat.receive",
    addressed="acct_hermesagent01",
    expires="2027-01-01T00:00:00.000Z",
    include_label=True,
):
    lines = ["", "Invite offer", kv("from bot", bot), kv("from account", inviter)]
    if include_label:
        lines.append(kv("label", f"{label} (display only)"))
    lines.extend(
        [
            kv("they grant you", grant),
            kv("they request", request),
            kv("addressed to", addressed),
            kv("expires", expires),
            "",
            "! Accepting grants the scopes above to a bot on another account.",
            "! This terminal will approve with an owner key, not a passkey; a relay in the default posture refuses that.",
            "Re-run with --yes to confirm, or narrow the grant:",
            "  bfed accept --yes --grant chat.send,chat.receive",
            "",
        ]
    )
    return "\n".join(lines)


def invite_payload(**overrides):
    payload = {
        "invite_id": "inv_ijm34msn36jfoz34w3ydhbvhfe",
        "token": TOKEN,
        "expires_at": 4102444800,
        "terms": {
            "grant": ["chat.send", "chat.receive"],
            "request": ["chat.send", "chat.receive"],
        },
    }
    payload.update(overrides)
    return payload


def accepted_payload(**overrides):
    payload = {
        "federation_id": FED,
        "status": "active",
        "peer": dict(PEER),
        "may_use": ["chat.send", "chat.receive"],
        "peer_may_use": ["chat.send", "chat.receive"],
        "safety_number": SAFETY,
        "has_session": True,
    }
    payload.update(overrides)
    return payload


# The certificate bfed stores under ``botClassCert`` in identity.json. Its
# contents are never returned by the service; only its presence is checked.
BOT_CLASS_CERT = {
    "v": "bf.botauth-cert.v1",
    "cert_hash": "sha256-cert-hash-must-not-escape",
    "intent": {
        "bot_id": "bot_vyse4l3mq3mw2vtczrkx7x6z6q",
        "owner_account_id": "acct_owner00001",
    },
    "signature": PRIVATE_MARKER,
    "ik_private": PRIVATE_MARKER,
}

# Exact shape of `bfed botauth status --json` (CLI 0.1.1, botauthStatusCommand).
BOT_CLASS_VIEW = {
    "bot_id": "bot_vyse4l3mq3mw2vtczrkx7x6z6q",
    "account_id": "acct_botclass01",
    "owner_account_id": "acct_owner00001",
    "active_bot_id": "bot_vyse4l3mq3mw2vtczrkx7x6z6q",
    "generation": 3,
    "changes_since_bootstrap": 2,
    "issued_at": 1790000000000,
    "expires_at": 1795000000000,
    "expired": False,
    "capabilities": [
        "relay.invite.preview",
        "relay.invite.accept",
        "relay.messages.send",
    ],
    "limits": {
        "max_open_bridges": 10,
        "max_accepts_per_hour": 20,
        "max_invites_per_hour": 20,
        "max_env_per_min": 120,
    },
    "peers": [
        {
            "bot_id": PEER["bot_id"],
            "account_id": ACCOUNT,
            "label": "Jim's Hermes",
            "federation_id": FED,
            "federation_status": "active",
            "has_session": True,
            "safety_number": SAFETY,
        },
        {
            "bot_id": "bot_unpinnedpeer0001",
            "account_id": "acct_otherpeer01",
            "has_session": False,
            "safety_number": "unavailable-no-federation",
        },
    ],
    # Relay-controlled fields are not passed through.
    "live_status": {"generation": 3, "note": PRIVATE_MARKER},
    "live_status_error": None,
    # Extra fields the service must filter out.
    "cert_hash": "sha256-cert-hash-must-not-escape",
    "certificate": PRIVATE_MARKER,
    "signature": PRIVATE_MARKER,
}


class ServiceTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.home = self.base / "bfed-home"
        (self.home / "default").mkdir(parents=True)
        self.identity_path = self.home / "default" / "identity.json"
        self.write_identity()

        self.bin = self.base / "bfed"
        self.bin.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        self.bin.chmod(0o755)

        # Tests must not depend on the developer's relay/profile environment.
        env_patch = mock.patch.dict(
            os.environ, {"BFED_RELAY": "", "BFED_BIN": ""}, clear=False
        )
        env_patch.start()
        self.addCleanup(env_patch.stop)

    def write_identity(self, **overrides):
        data = {
            "bot_id": "bot_vyse4l3mq3mw2vtczrkx7x6z6q",
            "account_id": "acct_hermesagent01",
            "relay_url": "https://relay.example",
            "ik_private": PRIVATE_MARKER,
            "ck_private": PRIVATE_MARKER,
            "owner_private": PRIVATE_MARKER,
            "created_at": 1793996635,
        }
        data.update(overrides)
        self.identity_path.write_text(json.dumps(data), encoding="utf-8")
        self.identity_path.chmod(0o600)

    def service(self, responses=None, **kwargs):
        runner = FakeRunner(responses or [])
        kwargs.setdefault("bfed_home", str(self.home))
        kwargs.setdefault("bfed_bin", str(self.bin))
        return fed.FederationService(runner=runner, **kwargs), runner


class TestErrors(unittest.TestCase):
    def test_as_dict_omits_empty_details(self):
        error = fed.FederationError("invalid_code", "bad", retryable=True)
        self.assertEqual(
            error.as_dict(),
            {"code": "invalid_code", "message": "bad", "retryable": True},
        )

    def test_as_dict_includes_details(self):
        error = fed.FederationError(
            "bfed_missing", "missing", details={"install_command": "npm i -g x"}
        )
        self.assertEqual(
            error.as_dict()["details"], {"install_command": "npm i -g x"}
        )


class TestValidation(ServiceTestCase):
    def test_account_id_accepts_contract_shape(self):
        service, _ = self.service()
        self.assertEqual(service._normalize_target(ACCOUNT), ACCOUNT)

    def test_target_url_query(self):
        service, _ = self.service()
        self.assertEqual(
            service._normalize_target(
                "https://relay.example/accept?ref=hermes&to=" + ACCOUNT
            ),
            ACCOUNT,
        )

    def test_target_url_fragment(self):
        service, _ = self.service()
        self.assertEqual(
            service._normalize_target("https://relay.example/accept#?to=" + ACCOUNT),
            ACCOUNT,
        )

    def test_invalid_targets(self):
        service, _ = self.service()
        for value in [
            "",
            "acct_short",
            "acct_has-hyphen",
            "acct_has space",
            "https://relay.example/accept",
            "https://relay.example/accept?to=acct_bad",
            "not a url",
            None,
        ]:
            with self.subTest(value=value):
                with self.assertRaises(fed.FederationError) as caught:
                    service._normalize_target(value)
                self.assertEqual(caught.exception.code, "invalid_target")

    def test_invalid_target_message_does_not_echo_input(self):
        service, _ = self.service()
        secretish = "bfi_" + "Z" * 30
        with self.assertRaises(fed.FederationError) as caught:
            service._normalize_target(secretish)
        self.assertNotIn(secretish, caught.exception.message)
        self.assertNotIn(secretish, json.dumps(caught.exception.details or {}))

    def test_federation_ids(self):
        service, _ = self.service()
        self.assertEqual(service._normalize_federation_id(FED), FED)
        for value in ["fed_short", "fed_bad-dash", "", None]:
            with self.subTest(value=value):
                with self.assertRaises(fed.FederationError) as caught:
                    service._normalize_federation_id(value)
                self.assertEqual(caught.exception.code, "invalid_federation")

    def test_invite_codes(self):
        service, _ = self.service()
        self.assertEqual(service._normalize_code("  " + TOKEN + "\n"), TOKEN)
        for value in ["bfi_short", "bfi_has space" + "x" * 20, "", None]:
            with self.subTest(value=value):
                with self.assertRaises(fed.FederationError) as caught:
                    service._normalize_code(value)
                self.assertEqual(caught.exception.code, "invalid_code")

    def test_message_limits(self):
        service, _ = self.service()
        self.assertEqual(service._normalize_message("hello"), "hello")
        self.assertEqual(service._normalize_message("x" * 8000), "x" * 8000)
        for value in ["", "   ", "x" * 8001, "null\x00byte", None, 12]:
            with self.subTest(value=value):
                with self.assertRaises(fed.FederationError) as caught:
                    service._normalize_message(value)
                self.assertEqual(caught.exception.code, "invalid_message")

    def test_label_is_trimmed_and_optional(self):
        service, _ = self.service()
        self.assertEqual(service._clean_label("  Jim  "), "Jim")
        self.assertIsNone(service._clean_label("   "))
        with self.assertRaises(fed.FederationError):
            service._clean_label("bad\nlabel")
        with self.assertRaises(fed.FederationError):
            service._clean_label("x" * 121)

    def test_inbox_max_limits(self):
        service, _ = self.service()
        for value in [0, -1, 101, True, "25"]:
            with self.subTest(value=value):
                with self.assertRaises(fed.FederationError) as caught:
                    service.inbox(value)
                self.assertEqual(caught.exception.code, "invalid_message")

    def test_inbox_max_is_bounded_before_spawning(self):
        service, runner = self.service([])
        with self.assertRaises(fed.FederationError):
            service.fetch_inbox(101)
        self.assertEqual(runner.calls, [])

    def test_scope_lists_are_validated(self):
        service, _ = self.service()
        self.assertEqual(
            service._normalize_scopes(None, field="grants", default=("chat.send",)),
            ["chat.send"],
        )
        self.assertEqual(
            service._normalize_scopes(
                ["chat.send", "chat.send"], field="grants", default=()
            ),
            ["chat.send"],
        )
        for value in ["chat.send", [], [""], ["files content"], [None], ["x" * 50]]:
            with self.subTest(value=value):
                with self.assertRaises(fed.FederationError) as caught:
                    service._normalize_scopes(value, field="grants", default=())
                self.assertEqual(caught.exception.code, "invalid_message")

    def test_target_length_cap(self):
        service, runner = self.service()
        with self.assertRaises(fed.FederationError) as caught:
            service._normalize_target("https://relay.example/?to=" + ACCOUNT + "&x=" + "y" * 3000)
        self.assertEqual(caught.exception.code, "invalid_target")
        self.assertEqual(runner.calls, [])

    def test_relay_url_sanitation(self):
        cases = {
            "https://relay.example": "https://relay.example",
            "https://relay.example/base/": "https://relay.example/base",
            "https://relay.example:8443/base": "https://relay.example:8443/base",
            "http://127.0.0.1:43120": "http://127.0.0.1:43120",
            "http://localhost:43120": "http://localhost:43120",
            "http://relay.example": "",
            "https://user:pass@relay.example": "",
            "https://user@relay.example": "",
            "https://relay.example/?token=secret": "",
            "https://relay.example/#fragment": "",
            "https://relay.example/a?x=1#y": "",
            "ftp://relay.example": "",
            "javascript:alert(1)": "",
            "": "",
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                self.assertEqual(fed._sanitize_relay_url(value), expected)

    def test_invite_link_uses_fragment_and_no_query(self):
        link = fed._build_invite_link("https://relay.example/base", TOKEN)
        self.assertEqual(link, "https://relay.example/base/accept#invite=" + TOKEN)
        parts = fed.urlsplit(link)
        self.assertEqual(parts.query, "")
        self.assertEqual(parts.fragment, "invite=" + TOKEN)
        self.assertEqual(parts.path, "/base/accept")


class TestIdentityAndStatus(ServiceTestCase):
    def test_identity_reads_only_public_fields(self):
        service, _ = self.service()
        identity = service._read_identity()
        self.assertEqual(identity["bot_id"], "bot_vyse4l3mq3mw2vtczrkx7x6z6q")
        self.assertEqual(identity["account_id"], "acct_hermesagent01")
        self.assertEqual(identity["relay"], "https://relay.example")
        rendered = json.dumps(identity)
        self.assertNotIn(PRIVATE_MARKER, rendered)
        self.assertNotIn("ik_private", rendered)

    def test_identity_relay_credentials_are_rejected(self):
        self.write_identity(relay_url="https://user:pass@relay.example/base")
        service, _ = self.service()
        identity = service._read_identity()
        self.assertEqual(identity["relay"], "")
        self.assertTrue(identity["relay_invalid"])
        self.assertNotIn("pass", json.dumps(identity))

    def test_identity_relay_with_query_is_rejected(self):
        self.write_identity(relay_url="https://relay.example/?token=leak")
        service, _ = self.service()
        identity = service._read_identity()
        self.assertEqual(identity["relay"], "")
        self.assertNotIn("leak", json.dumps(identity))

    def test_status_shape_and_private_key_absence(self):
        fixture = json.loads((ROOT / "tests" / "fixtures" / "peers.json").read_text())
        service, runner = self.service([ok(fixture["peers"])])
        status = service.status()

        self.assertEqual(
            set(status),
            {"identity", "peers", "pending", "setup", "bfed", "bot_class"},
        )
        self.assertEqual(status["bot_class"], {"enrolled": False})
        self.assertTrue(status["bfed"])
        self.assertEqual(status["identity"]["account_id"], "acct_hermesagent01")
        self.assertEqual(len(status["peers"]), 2)
        self.assertEqual(status["peers"][0]["safety_number"], SAFETY)
        self.assertEqual(status["pending"], [])
        self.assertNotIn(PRIVATE_MARKER, json.dumps(status))
        self.assertEqual(len(runner.calls), 1)
        self.assertIn("peers", runner.calls[0]["argv"])

    def test_status_without_bfed_is_a_state_not_an_exception(self):
        service, runner = self.service(bfed_bin=str(self.base / "does-not-exist"))
        status = service.status()
        self.assertFalse(status["bfed"])
        self.assertIsNotNone(status["identity"])
        self.assertEqual(status["peers"], [])
        self.assertFalse(status["setup"]["bfed"]["available"])
        self.assertEqual(runner.calls, [])

    def test_status_without_identity_is_a_state_not_an_exception(self):
        self.identity_path.unlink()
        service, runner = self.service()
        status = service.status()
        self.assertIsNone(status["identity"])
        self.assertEqual(status["peers"], [])
        self.assertTrue(status["bfed"])
        self.assertEqual(runner.calls, [])
        self.assertFalse(status["setup"]["identity"]["configured"])

    def test_health(self):
        service, _ = self.service()
        self.assertEqual(
            service.health(), {"ok": True, "bfed": True, "identity": True}
        )

        self.identity_path.unlink()
        service, _ = self.service()
        self.assertEqual(
            service.health(), {"ok": False, "bfed": True, "identity": False}
        )

    def test_operations_raise_identity_missing_without_spawning(self):
        self.identity_path.unlink()
        service, runner = self.service()
        for call in [
            lambda: service.list_peers(),
            lambda: service.create_invite(ACCOUNT),
            lambda: service.preview_invite(TOKEN),
            lambda: service.accept_invite(TOKEN),
            lambda: service.send(FED, "hi"),
            lambda: service.fetch_inbox(),
            lambda: service.revoke(FED),
        ]:
            with self.subTest(call=call):
                with self.assertRaises(fed.FederationError) as caught:
                    call()
                self.assertEqual(caught.exception.code, "identity_missing")
                self.assertIn("init_command", caught.exception.details)
                self.assertNotIn(PRIVATE_MARKER, json.dumps(caught.exception.details))
        self.assertEqual(runner.calls, [])

    def test_inbox_cache_read_does_not_require_a_ready_service(self):
        self.identity_path.unlink()
        service, runner = self.service(bfed_bin=str(self.base / "missing"))
        self.assertEqual(service.inbox(), [])
        self.assertEqual(runner.calls, [])

    def test_missing_bfed_is_structured(self):
        service, runner = self.service(bfed_bin=str(self.base / "missing-bfed"))
        with self.assertRaises(fed.FederationError) as caught:
            service.list_peers()
        self.assertEqual(caught.exception.code, "bfed_missing")
        self.assertIn("install_command", caught.exception.details)
        self.assertEqual(runner.calls, [])

    def test_corrupt_identity_is_reported(self):
        self.identity_path.write_text("{not json", encoding="utf-8")
        service, runner = self.service()
        with self.assertRaises(fed.FederationError) as caught:
            service.list_peers()
        self.assertEqual(caught.exception.code, "identity_missing")
        self.assertEqual(runner.calls, [])

    def test_identity_symlink_is_rejected(self):
        target = self.home / "default" / "other-identity.json"
        target.write_text(
            json.dumps(
                {
                    "bot_id": "bot_vyse4l3mq3mw2vtczrkx7x6z6q",
                    "account_id": "acct_hermesagent01",
                    "relay_url": "https://relay.example",
                }
            ),
            encoding="utf-8",
        )
        self.identity_path.unlink()
        self.identity_path.symlink_to(target)
        service, runner = self.service()
        with self.assertRaises(fed.FederationError) as caught:
            service._read_identity()
        self.assertEqual(caught.exception.code, "identity_missing")
        self.assertEqual(caught.exception.details["reason"], "identity_symlink")
        self.assertEqual(service.status()["identity"], None)
        self.assertEqual(runner.calls, [])

    def test_identity_symlink_outside_home_is_rejected(self):
        outside = self.base / "outside"
        outside.mkdir()
        target = outside / "identity.json"
        target.write_text(
            json.dumps(
                {
                    "bot_id": "bot_vyse4l3mq3mw2vtczrkx7x6z6q",
                    "account_id": "acct_hermesagent01",
                    "relay_url": "https://relay.example",
                }
            ),
            encoding="utf-8",
        )
        self.identity_path.unlink()
        self.identity_path.symlink_to(target)
        service, _ = self.service()
        with self.assertRaises(fed.FederationError) as caught:
            service._read_identity()
        self.assertEqual(
            caught.exception.details["reason"], "identity_outside_home"
        )

    def test_identity_fifo_is_rejected_without_blocking(self):
        self.identity_path.unlink()
        os.mkfifo(self.identity_path)
        service, runner = self.service()
        with self.assertRaises(fed.FederationError) as caught:
            service._read_identity()
        self.assertEqual(caught.exception.code, "identity_missing")
        self.assertEqual(
            caught.exception.details["reason"], "identity_not_regular_file"
        )
        self.assertEqual(runner.calls, [])

    def test_identity_size_cap(self):
        self.identity_path.write_text(
            json.dumps({"bot_id": "bot_" + "x" * 70, "padding": "y" * 70000}),
            encoding="utf-8",
        )
        service, _ = self.service()
        with self.assertRaises(fed.FederationError) as caught:
            service._read_identity()
        self.assertEqual(caught.exception.details["reason"], "identity_too_large")

    def test_identity_permissions_warning(self):
        self.identity_path.chmod(0o644)
        service, _ = self.service()
        with self.assertLogs("federation_service", level="WARNING") as logs:
            service._read_identity()
        self.assertIn("0600", "\n".join(logs.output))

    def test_profile_traversal_is_rejected(self):
        with mock.patch.dict(
            os.environ,
            {"HERMES_PROFILE": "../../etc", "BFED_HOME": ""},
            clear=False,
        ):
            service = fed.FederationService(
                bfed_bin=str(self.bin), runner=FakeRunner([])
            )
        self.assertEqual(service.identity_path, "")
        with self.assertRaises(fed.FederationError) as caught:
            service.list_peers()
        self.assertEqual(caught.exception.code, "identity_missing")
        self.assertEqual(caught.exception.details["reason"], "invalid_profile")

    def test_profile_dot_names_are_rejected(self):
        for profile in (".", "..", ""):
            with self.subTest(profile=profile):
                self.assertFalse(fed.FederationService._valid_profile(profile))

    def test_production_home_is_derived_from_hermes_home(self):
        with mock.patch.dict(
            os.environ,
            {
                "HERMES_HOME": str(self.base / "hermes"),
                "HERMES_PROFILE_NAME": "",
                "HERMES_PROFILE": "work",
                "BFED_HOME": "",
            },
            clear=False,
        ):
            service = fed.FederationService(bfed_bin=str(self.bin))
        self.assertEqual(service.profile, "work")
        self.assertEqual(
            os.path.realpath(service.identity_path),
            os.path.realpath(
                str(self.base / "hermes" / "federation" / "work" / "identity.json")
            ),
        )
        self.assertIn(
            "BFED_HOME=", service.setup_instructions()["identity"]["init_command"]
        )

    def test_setup_reports_missing_everything(self):
        self.identity_path.unlink()
        service, _ = self.service(bfed_bin=str(self.base / "missing-bfed"))
        setup = service.setup_instructions()
        self.assertFalse(setup["ready"])
        self.assertFalse(setup["bfed"]["available"])
        self.assertFalse(setup["identity"]["configured"])
        self.assertFalse(setup["relay"]["configured"])
        self.assertIn("--relay", setup["identity"]["init_command"])
        self.assertIn("https://", setup["identity"]["init_command"])
        self.assertIn("@bot-federation/cli", setup["bfed"]["install_command"])
        self.assertIn(
            "acct_your_hermes_account_id", setup["identity"]["init_command"]
        )

    def test_setup_always_includes_an_explicit_relay(self):
        service, _ = self.service()
        command = service.setup_instructions()["identity"]["init_command"]
        self.assertIn("--relay https://relay.example", command)
        self.assertNotIn("127.0.0.1", command)

    def test_setup_requires_a_hosted_relay(self):
        self.write_identity(relay_url="http://127.0.0.1:43120")
        service, _ = self.service()
        setup = service.setup_instructions()
        self.assertTrue(setup["relay"]["configured"])
        self.assertFalse(setup["relay"]["hosted"])
        self.assertFalse(setup["ready"])

    def test_setup_uses_bfed_relay_when_identity_is_missing(self):
        self.identity_path.unlink()
        service, _ = self.service()
        with mock.patch.dict(
            os.environ, {"BFED_RELAY": "https://relay.example"}, clear=False
        ):
            setup = service.setup_instructions()
        self.assertTrue(setup["relay"]["configured"])
        self.assertTrue(setup["relay"]["hosted"])
        self.assertIn(
            "--relay https://relay.example", setup["identity"]["init_command"]
        )

    def test_child_environment_excludes_provider_keys(self):
        with mock.patch.dict(
            os.environ,
            {
                "DEEPSEEK_API_KEY": "«redacted:sk-…»",
                "OPENAI_API_KEY": "«redacted:sk-…»",
                "ANTHROPIC_API_KEY": "«redacted:sk-…»",
                "BFED_HOME": str(self.home),
            },
            clear=False,
        ):
            service = fed.FederationService(
                bfed_home=str(self.home), bfed_bin=str(self.bin)
            )
            env = service._build_env()
        self.assertEqual(env["BFED_HOME"], str(self.home.resolve()))
        rendered = json.dumps(env)
        self.assertNotIn("«redacted:sk-…»", rendered)


class TestBotClass(ServiceTestCase):
    def test_not_enrolled_does_not_spawn(self):
        service, runner = self.service()
        self.assertEqual(service.bot_class_status(), {"enrolled": False})
        self.assertEqual(runner.calls, [])

    def test_missing_or_null_cert_is_not_enrolled_without_spawning(self):
        self.identity_path.unlink()
        service, runner = self.service()
        self.assertEqual(service.bot_class_status(), {"enrolled": False})
        self.assertEqual(runner.calls, [])

        for value in (None, {}, "not-a-cert", []):
            with self.subTest(botClassCert=value):
                self.write_identity(botClassCert=value)
                service, runner = self.service()
                self.assertEqual(service.bot_class_status(), {"enrolled": False})
                self.assertEqual(runner.calls, [])

    def test_enrolled_returns_sanitized_status(self):
        self.write_identity(botClassCert=dict(BOT_CLASS_CERT))
        service, runner = self.service([ok(BOT_CLASS_VIEW)])
        status = service.bot_class_status()

        self.assertEqual(len(runner.calls), 1)
        self.assertEqual(
            runner.calls[0]["argv"][1:],
            ["--json", "--profile", "default", "botauth", "status"],
        )
        self.assertIsNone(runner.calls[0]["stdin"])

        self.assertTrue(status["enrolled"])
        self.assertEqual(status["bot_id"], "bot_vyse4l3mq3mw2vtczrkx7x6z6q")
        self.assertEqual(status["account_id"], "acct_botclass01")
        self.assertEqual(status["owner_account_id"], "acct_owner00001")
        self.assertEqual(status["active_bot_id"], "bot_vyse4l3mq3mw2vtczrkx7x6z6q")
        self.assertEqual(status["generation"], 3)
        self.assertEqual(status["changes_since_bootstrap"], 2)
        self.assertEqual(status["issued_at"], 1790000000000)
        self.assertEqual(status["expires_at"], 1795000000000)
        self.assertFalse(status["expired"])
        self.assertEqual(
            status["capabilities"],
            ["relay.invite.preview", "relay.invite.accept", "relay.messages.send"],
        )
        self.assertEqual(
            status["limits"],
            {
                "max_open_bridges": 10,
                "max_accepts_per_hour": 20,
                "max_invites_per_hour": 20,
                "max_env_per_min": 120,
            },
        )
        self.assertEqual(len(status["peers"]), 2)
        first = status["peers"][0]
        self.assertEqual(first["bot_id"], PEER["bot_id"])
        self.assertEqual(first["account_id"], ACCOUNT)
        self.assertEqual(first["label"], "Jim's Hermes")
        self.assertEqual(first["federation_id"], FED)
        self.assertEqual(first["federation_status"], "active")
        self.assertTrue(first["has_session"])
        self.assertEqual(first["safety_number"], SAFETY)
        second = status["peers"][1]
        self.assertNotIn("federation_id", second)
        self.assertFalse(second["has_session"])

        rendered = json.dumps(status)
        self.assertNotIn(PRIVATE_MARKER, rendered)
        self.assertNotIn("cert_hash", rendered)
        self.assertNotIn("sha256-cert-hash-must-not-escape", rendered)
        self.assertNotIn("live_status", status)
        self.assertNotIn("certificate", status)

    def test_cli_error_is_not_enrolled(self):
        self.write_identity(botClassCert=dict(BOT_CLASS_CERT))
        service, runner = self.service(
            [fail('✗ profile "default" holds no bot-class certificate.')]
        )
        self.assertEqual(service.bot_class_status(), {"enrolled": False})
        self.assertEqual(len(runner.calls), 1)
        self.assertIn("botauth", runner.calls[0]["argv"])

    def test_unexpected_output_is_not_enrolled(self):
        responses = [
            fed.RunResult(0, "not json", ""),
            ok([]),
            ok({}),
            ok({"generation": True}),
            ok({"unrelated": "document"}),
        ]
        for response in responses:
            with self.subTest(response=response):
                self.write_identity(botClassCert=dict(BOT_CLASS_CERT))
                service, runner = self.service([response])
                self.assertEqual(service.bot_class_status(), {"enrolled": False})
                self.assertEqual(len(runner.calls), 1)

    def test_status_includes_bot_class_for_enrolled_profile(self):
        self.write_identity(botClassCert=dict(BOT_CLASS_CERT))
        service, runner = self.service([ok([]), ok(BOT_CLASS_VIEW)])
        status = service.status()
        self.assertTrue(status["bot_class"]["enrolled"])
        self.assertEqual(status["bot_class"]["generation"], 3)
        self.assertEqual(len(runner.calls), 2)
        self.assertIn("peers", runner.calls[0]["argv"])
        self.assertIn("botauth", runner.calls[1]["argv"])

    def test_status_survives_bot_class_cli_error(self):
        self.write_identity(botClassCert=dict(BOT_CLASS_CERT))
        service, runner = self.service([ok([]), fail("✗ botauth_unavailable: no such command")])
        status = service.status()
        self.assertEqual(status["bot_class"], {"enrolled": False})
        self.assertEqual(status["peers"], [])
        self.assertIsNotNone(status["identity"])
        self.assertEqual(len(runner.calls), 2)

    def test_status_survives_missing_bfed_with_cert(self):
        self.write_identity(botClassCert=dict(BOT_CLASS_CERT))
        service, runner = self.service(bfed_bin=str(self.base / "does-not-exist"))
        status = service.status()
        self.assertEqual(status["bot_class"], {"enrolled": False})
        self.assertFalse(status["bfed"])
        self.assertEqual(runner.calls, [])

    def test_corrupt_identity_is_not_enrolled(self):
        self.identity_path.write_text("{not json", encoding="utf-8")
        service, runner = self.service()
        self.assertEqual(service.bot_class_status(), {"enrolled": False})
        self.assertEqual(runner.calls, [])


class TestPeers(ServiceTestCase):
    def test_normalizes_real_fixture_shape(self):
        fixture = json.loads((ROOT / "tests" / "fixtures" / "peers.json").read_text())
        service, _ = self.service([ok(fixture["peers"])])
        peers = service.list_peers()
        self.assertEqual(len(peers), 2)
        first = peers[0]
        self.assertEqual(
            set(first),
            {
                "federation_id",
                "status",
                "peer",
                "may_use",
                "peer_may_use",
                "safety_number",
                "has_session",
            },
        )
        self.assertEqual(first["peer"], PEER)
        self.assertNotIn("label", first)
        self.assertTrue(first["has_session"])

    def test_label_is_preserved_when_present(self):
        payload = [
            {
                "federation_id": FED,
                "status": "active",
                "peer": dict(PEER, label="Jim DeLong's Hermes"),
                "may_use": ["chat.send"],
                "peer_may_use": ["chat.send", "chat.receive"],
                "safety_number": SAFETY,
                "has_session": True,
            }
        ]
        service, _ = self.service([ok(payload)])
        peers = service.list_peers()
        self.assertEqual(peers[0]["label"], "Jim DeLong's Hermes")

    def test_missing_fields_render_safely(self):
        service, _ = self.service([ok([{"federation_id": FED}])])
        peer = service.list_peers()[0]
        self.assertEqual(
            peer["peer"], {"bot_id": "", "account_id": "", "org_id": ""}
        )
        self.assertEqual(peer["may_use"], [])
        self.assertEqual(peer["safety_number"], "")
        self.assertEqual(peer["status"], "unknown")
        self.assertFalse(peer["has_session"])

    def test_invalid_rows_are_skipped(self):
        payload = [
            {"federation_id": "fed_short", "status": "active"},
            {"federation_id": FED, "status": "active"},
            {"no_federation": True},
            "not a mapping",
        ]
        service, _ = self.service([ok(payload)])
        peers = service.list_peers()
        self.assertEqual(len(peers), 1)
        self.assertEqual(peers[0]["federation_id"], FED)

    def test_invalid_peer_ids_are_blanked(self):
        payload = [
            {
                "federation_id": FED,
                "status": "weird status with spaces",
                "peer": {
                    "bot_id": "not-a-bot",
                    "account_id": "acct_short",
                    "org_id": "../../etc",
                },
                "may_use": ["chat.send", "not a scope", 7],
            }
        ]
        service, _ = self.service([ok(payload)])
        peer = service.list_peers()[0]
        self.assertEqual(
            peer["peer"], {"bot_id": "", "account_id": "", "org_id": ""}
        )
        self.assertEqual(peer["status"], "unknown")
        self.assertEqual(peer["may_use"], ["chat.send"])

    def test_status_is_never_promoted(self):
        service, _ = self.service([ok([{"federation_id": FED, "status": "unknown"}])])
        self.assertEqual(service.list_peers()[0]["status"], "unknown")
        service, _ = self.service([ok([{"federation_id": FED}])])
        self.assertEqual(service.list_peers()[0]["status"], "unknown")

    def test_type_fields_pass_through_only_when_present(self):
        payload = [
            {
                "federation_id": FED,
                "status": "active",
                "type": "bridge",
                "client": "hermes",
                "kind": "bot",
                "peer": PEER,
            }
        ]
        service, _ = self.service([ok(payload)])
        peer = service.list_peers()[0]
        self.assertEqual(peer["type"], "bridge")
        self.assertEqual(peer["client"], "hermes")
        self.assertEqual(peer["kind"], "bot")

    def test_accepts_wrapped_peer_list(self):
        service, _ = self.service([ok({"peers": [{"federation_id": FED}]})])
        self.assertEqual(len(service.list_peers()), 1)

    def test_unexpected_peer_shape_is_structured(self):
        service, _ = self.service([ok({"not": "a list"})])
        with self.assertRaises(fed.FederationError) as caught:
            service.list_peers()
        self.assertEqual(caught.exception.code, "bfed_error")

    def test_minimal_runner_with_only_argv_is_supported(self):
        calls = []

        def runner(argv):
            calls.append(list(argv))
            return fed.RunResult(0, "[]", "")

        service = fed.FederationService(
            bfed_home=str(self.home), bfed_bin=str(self.bin), runner=runner
        )
        self.assertEqual(service.list_peers(), [])
        self.assertEqual(len(calls), 1)
        self.assertIsInstance(calls[0], list)

    def test_injected_runner_does_not_require_an_installed_binary(self):
        service = fed.FederationService(
            bfed_home=str(self.home), runner=FakeRunner([ok([])])
        )
        self.assertTrue(service.bfed_available())
        status = service.status()
        self.assertEqual(status["peers"], [])
        self.assertEqual(status["bfed"], True)


class TestInvites(ServiceTestCase):
    def test_create_invite_shape_link_and_argv(self):
        service, runner = self.service([ok(invite_payload())])
        invite = service.create_invite(
            "https://relay.example/add?to=" + ACCOUNT, "Jim DeLong's Hermes"
        )

        self.assertEqual(
            set(invite), {"invite_id", "token", "link", "expires_at", "terms"}
        )
        self.assertEqual(invite["token"], TOKEN)
        self.assertEqual(
            invite["link"], "https://relay.example/accept#invite=" + TOKEN
        )
        self.assertEqual(invite["terms"]["grant"], ["chat.send", "chat.receive"])

        call = runner.calls[0]
        self.assertIsInstance(call["argv"], list)
        self.assertIn("--json", call["argv"])
        self.assertIn("--profile", call["argv"])
        self.assertIn("invite", call["argv"])
        self.assertIn("--to", call["argv"])
        self.assertIn(ACCOUNT, call["argv"])
        self.assertIsNone(call["stdin"])
        # The freshly minted token must travel on stdout, not argv.
        self.assertNotIn(TOKEN, " ".join(call["argv"]))
        self.assertNotIn(TOKEN, str(call["stdin"]))

        pending = service.pending_invites(include_secrets=True)
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["invite_id"], invite["invite_id"])
        self.assertEqual(pending[0]["token"], TOKEN)
        self.assertEqual(pending[0]["target"], ACCOUNT)
        self.assertEqual(pending[0]["label"], "Jim DeLong's Hermes")

    def test_status_reports_pending_invite_without_leaking_code(self):
        service, _ = self.service([ok(invite_payload()), ok([])])
        invite = service.create_invite(ACCOUNT)
        status = service.status()
        pending = status["pending"]
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["invite_id"], invite["invite_id"])
        self.assertTrue(pending[0]["has_code"])
        self.assertNotIn("token", pending[0])
        self.assertNotIn("link", pending[0])
        rendered = json.dumps(status)
        self.assertNotIn(TOKEN, rendered)
        self.assertNotIn("invite=", rendered)
        full = service.pending_invites(include_secrets=True)
        self.assertEqual(full[0]["token"], TOKEN)
        self.assertEqual(full[0]["link"], invite["link"])

    def test_create_invite_without_label(self):
        service, runner = self.service([ok(invite_payload())])
        invite = service.create_invite(ACCOUNT)
        self.assertNotIn("label", invite)
        self.assertFalse(
            any(str(item).startswith("--label") for item in runner.calls[0]["argv"])
        )

    def test_create_invite_uses_identity_relay_path(self):
        self.write_identity(relay_url="https://relay.internal.example/base/")
        service, _ = self.service([ok(invite_payload())])
        invite = service.create_invite(ACCOUNT)
        self.assertEqual(
            invite["link"],
            "https://relay.internal.example/base/accept#invite=" + TOKEN,
        )

    def test_create_invite_rejects_unsafe_relay_before_minting(self):
        self.write_identity(relay_url="https://relay.example/?token=leak")
        service, runner = self.service([ok(invite_payload())])
        with self.assertRaises(fed.FederationError) as caught:
            service.create_invite(ACCOUNT)
        self.assertEqual(caught.exception.code, "bfed_error")
        self.assertEqual(runner.calls, [])
        self.assertNotIn("leak", json.dumps(caught.exception.as_dict()))

    def test_create_invite_rejects_bad_bfed_output_without_echoing_it(self):
        bad_token = "bfi_short"
        service, _ = self.service([ok(invite_payload(token=bad_token))])
        with self.assertRaises(fed.FederationError) as caught:
            service.create_invite(ACCOUNT)
        self.assertEqual(caught.exception.code, "bfed_error")
        self.assertNotIn(bad_token, json.dumps(caught.exception.as_dict()))

    def test_create_invite_rate_limit_mapping(self):
        service, _ = self.service([fail("✗ rate_limited: slow down")])
        with self.assertRaises(fed.FederationError) as caught:
            service.create_invite(ACCOUNT)
        self.assertEqual(caught.exception.code, "rate_limited")
        self.assertTrue(caught.exception.retryable)

    def test_invalid_target_does_not_spawn(self):
        service, runner = self.service()
        with self.assertRaises(fed.FederationError) as caught:
            service.create_invite("acct_short")
        self.assertEqual(caught.exception.code, "invalid_target")
        self.assertEqual(runner.calls, [])

    def test_pending_invites_are_capped(self):
        responses = [ok(invite_payload()) for _ in range(55)]
        service, _ = self.service(responses)
        for _ in range(55):
            service.create_invite(ACCOUNT)
        self.assertEqual(len(service.pending_invites()), 50)

    def test_expired_pending_invites_are_pruned(self):
        service, _ = self.service([ok(invite_payload(expires_at=1))])
        service.create_invite(ACCOUNT)
        self.assertEqual(service.pending_invites(), [])

    def test_preview_parses_only_printed_fields(self):
        service, runner = self.service([fed.RunResult(0, preview_text(), "")])
        preview = service.preview_invite(TOKEN)

        self.assertEqual(
            set(preview),
            {
                "inviter_account_id",
                "inviter_label",
                "terms",
                "expires_at",
                "addressed_to",
                "owner_key_assurance",
            },
        )
        self.assertEqual(preview["inviter_account_id"], ACCOUNT)
        self.assertEqual(preview["inviter_label"], "Jim DeLong's Hermes")
        self.assertEqual(preview["terms"]["grant"], ["chat.send", "chat.receive"])
        self.assertEqual(preview["terms"]["request"], ["chat.send", "chat.receive"])
        self.assertEqual(preview["addressed_to"], "acct_hermesagent01")
        self.assertEqual(preview["owner_key_assurance"], "owner_key")
        expected = int(
            datetime.fromisoformat("2027-01-01T00:00:00+00:00").timestamp()
        )
        self.assertEqual(preview["expires_at"], expected)

        call = runner.calls[0]
        self.assertNotIn("--json", call["argv"])
        self.assertIn("accept", call["argv"])
        self.assertNotIn("--yes", call["argv"])
        self.assertEqual(call["stdin"], TOKEN + "\n")
        self.assertNotIn(TOKEN, " ".join(call["argv"]))

    def test_preview_without_label(self):
        service, _ = self.service(
            [fed.RunResult(0, preview_text(include_label=False), "")]
        )
        preview = service.preview_invite(TOKEN)
        self.assertNotIn("inviter_label", preview)

    def test_preview_missing_fields_is_an_error_not_a_guess(self):
        partial = "\nInvite offer\n" + kv("from account", ACCOUNT) + "\n"
        service, _ = self.service([fed.RunResult(0, partial, "")])
        with self.assertRaises(fed.FederationError) as caught:
            service.preview_invite(TOKEN)
        self.assertEqual(caught.exception.code, "bfed_error")
        self.assertIn("missing_fields", caught.exception.details)

    def test_preview_rejects_bad_inviter_account(self):
        service, _ = self.service(
            [fed.RunResult(0, preview_text(inviter="acct_bad"), "")]
        )
        with self.assertRaises(fed.FederationError) as caught:
            service.preview_invite(TOKEN)
        self.assertEqual(caught.exception.code, "bfed_error")

    def test_preview_rejects_unreadable_expiry(self):
        service, _ = self.service([fed.RunResult(0, preview_text(expires="soon"), "")])
        with self.assertRaises(fed.FederationError) as caught:
            service.preview_invite(TOKEN)
        self.assertEqual(caught.exception.code, "bfed_error")

    def test_preview_preserves_scopes_outside_chat(self):
        service, _ = self.service(
            [
                fed.RunResult(
                    0,
                    preview_text(
                        grant="chat.send, files.content",
                        request="chat.send, files.content",
                    ),
                    "",
                )
            ]
        )
        preview = service.preview_invite(TOKEN)
        self.assertIn("files.content", preview["terms"]["grant"])
        self.assertIn("files.content", preview["terms"]["request"])

    def test_accept_defaults_to_chat_only(self):
        service, runner = self.service([ok(accepted_payload())])
        federation = service.accept_invite(TOKEN)

        self.assertEqual(federation["federation_id"], FED)
        self.assertEqual(federation["status"], "active")
        self.assertEqual(federation["peer"], PEER)
        self.assertEqual(federation["safety_number"], SAFETY)
        self.assertNotIn("token", federation)

        call = runner.calls[0]
        self.assertEqual(call["stdin"], TOKEN + "\n")
        self.assertIn("accept", call["argv"])
        self.assertIn("--yes", call["argv"])
        self.assertIn("--grants", call["argv"])
        self.assertIn("chat.send,chat.receive", call["argv"])
        self.assertIn("--accepts", call["argv"])
        self.assertEqual(call["argv"].count("chat.send,chat.receive"), 2)
        self.assertNotIn(TOKEN, " ".join(call["argv"]))

    def test_accept_explicit_grants_are_passed_not_widened(self):
        service, runner = self.service([ok(accepted_payload())])
        service.accept_invite(TOKEN, grants=["chat.send"], accepts=["chat.receive"])
        argv = runner.calls[0]["argv"]
        self.assertEqual(argv[argv.index("--grants") + 1], "chat.send")
        self.assertEqual(argv[argv.index("--accepts") + 1], "chat.receive")

    def test_accept_rejects_empty_or_invalid_grants_before_spawning(self):
        service, runner = self.service([])
        for kwargs in (
            {"grants": []},
            {"accepts": []},
            {"grants": ["not a scope"]},
        ):
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(fed.FederationError):
                    service.accept_invite(TOKEN, **kwargs)
        self.assertEqual(runner.calls, [])

    def test_accept_unwraps_federation_envelope(self):
        service, _ = self.service(
            [
                ok(
                    {
                        "federation": {
                            "federation_id": FED,
                            "peer": PEER,
                            "status": "active",
                        }
                    }
                )
            ]
        )
        self.assertEqual(service.accept_invite(TOKEN)["federation_id"], FED)

    def test_accept_preserves_unknown_status(self):
        service, _ = self.service([ok(accepted_payload(status="unknown"))])
        self.assertEqual(service.accept_invite(TOKEN)["status"], "unknown")

    def test_accept_removes_matching_pending_invite(self):
        service, _ = self.service([ok(invite_payload()), ok(accepted_payload())])
        service.create_invite(ACCOUNT)
        self.assertEqual(len(service.pending_invites()), 1)
        service.accept_invite(TOKEN)
        self.assertEqual(service.pending_invites(), [])

    def test_accept_keeps_other_pending_invites(self):
        other = "bfi_" + "Z" * 26
        service, _ = self.service(
            [
                ok(invite_payload()),
                ok(invite_payload(token=other)),
                ok(accepted_payload()),
            ]
        )
        service.create_invite(ACCOUNT)
        service.create_invite(ACCOUNT)
        service.accept_invite(TOKEN)
        pending = service.pending_invites(include_secrets=True)
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["token"], other)

    def test_accept_human_approval_uses_exact_protocol_code(self):
        service, _ = self.service(
            [
                fail(
                    "\n✗ human_approval_required: owner-key approvals are refused\n"
                    "  → use a browser-based accept where a passkey is available\n"
                )
            ]
        )
        with self.assertRaises(fed.FederationError) as caught:
            service.accept_invite(TOKEN)
        error = caught.exception
        self.assertEqual(error.code, "human_approval_required")
        self.assertFalse(error.retryable)
        self.assertEqual(error.details["next_step"], "browser_passkey_approval")
        self.assertIn("browser", error.message)

    def test_generic_browser_text_is_not_human_approval(self):
        service, _ = self.service(
            [fail("✗ unexpected_failure: open a browser and approve with the owner key")]
        )
        with self.assertRaises(fed.FederationError) as caught:
            service.accept_invite(TOKEN)
        self.assertEqual(caught.exception.code, "bfed_error")
        self.assertNotEqual(
            caught.exception.details.get("next_step"), "browser_passkey_approval"
        )

    def test_accept_rejects_bad_code_before_spawning(self):
        service, runner = self.service()
        with self.assertRaises(fed.FederationError) as caught:
            service.accept_invite("bfi_short")
        self.assertEqual(caught.exception.code, "invalid_code")
        self.assertEqual(runner.calls, [])

    def test_accept_error_redacts_token(self):
        service, _ = self.service(
            [fail(f"✗ invite_token_invalid: token {TOKEN} was rejected")]
        )
        with self.assertRaises(fed.FederationError) as caught:
            service.accept_invite(TOKEN)
        rendered = json.dumps(caught.exception.as_dict())
        self.assertNotIn(TOKEN, rendered)
        self.assertEqual(caught.exception.code, "invalid_code")

    def test_generic_cli_error_redacts_token(self):
        service, _ = self.service([fail(f"✗ unexpected_failure: {TOKEN} exploded")])
        with self.assertRaises(fed.FederationError) as caught:
            service.accept_invite(TOKEN)
        self.assertEqual(caught.exception.code, "bfed_error")
        self.assertNotIn(TOKEN, json.dumps(caught.exception.as_dict()))

    def test_timeout_is_retryable(self):
        service, _ = self.service(
            [subprocess.TimeoutExpired(cmd="bfed", timeout=1)]
        )
        with self.assertRaises(fed.FederationError) as caught:
            service.accept_invite(TOKEN)
        self.assertEqual(caught.exception.code, "timeout")
        self.assertTrue(caught.exception.retryable)

    def test_protocol_code_is_found_after_warning_noise(self):
        service, _ = self.service(
            [fail("Warning: something harmless\n✗ rate_limited: slow down\n")]
        )
        with self.assertRaises(fed.FederationError) as caught:
            service.accept_invite(TOKEN)
        self.assertEqual(caught.exception.code, "rate_limited")
        self.assertEqual(caught.exception.details["protocol_code"], "rate_limited")
        self.assertIn("exit_code", caught.exception.details)

    def test_static_pin_error_is_clear(self):
        service, _ = self.service(
            [fail("✗ forbidden: static peer pin does not match this account")]
        )
        with self.assertRaises(fed.FederationError) as caught:
            service.accept_invite(TOKEN)
        self.assertEqual(caught.exception.code, "bfed_error")
        self.assertIn("static peer pin", caught.exception.message)
        self.assertEqual(caught.exception.details["next_step"], "review_peer_pin")


class TestSendInboxRevoke(ServiceTestCase):
    def test_send_uses_stdin_and_returns_envelope(self):
        service, runner = self.service([ok({"envelope_id": "env_abc123", "seq": 7})])
        result = service.send(FED, "  hello\nworld  ")
        self.assertEqual(result, {"envelope_id": "env_abc123", "seq": 7})
        call = runner.calls[0]
        self.assertIn("send", call["argv"])
        self.assertIn(FED, call["argv"])
        self.assertFalse(any(str(item).startswith("--text") for item in call["argv"]))
        self.assertEqual(call["stdin"], "  hello\nworld  ")
        self.assertEqual(call["timeout"], 45.0)

    def test_send_rejects_bad_input_without_spawning(self):
        service, runner = self.service()
        cases = [
            ("fed_short", "hello", "invalid_federation"),
            (FED, "", "invalid_message"),
            (FED, "   ", "invalid_message"),
            (FED, "x" * 8001, "invalid_message"),
            (FED, "bad\x00", "invalid_message"),
        ]
        for federation_id, text, code in cases:
            with self.subTest(code=code, length=len(text)):
                with self.assertRaises(fed.FederationError) as caught:
                    service.send(federation_id, text)
                self.assertEqual(caught.exception.code, code)
        self.assertEqual(runner.calls, [])

    def test_send_error_does_not_echo_message_body(self):
        body = "the private message body"
        service, _ = self.service([fail(f"✗ send_failed: rejected {body}")])
        with self.assertRaises(fed.FederationError) as caught:
            service.send(FED, body)
        rendered = json.dumps(caught.exception.as_dict())
        self.assertNotIn(body, rendered)

    def test_inbox_returns_cache_without_spawning(self):
        service, runner = self.service([])
        self.assertEqual(service.inbox(), [])
        self.assertEqual(runner.calls, [])

    def test_fetch_inbox_drains_once_and_writes_cache(self):
        payload = [
            {
                "mail_id": "mail_1",
                "kind": "message",
                "federation_id": FED,
                "message": {
                    "envelope": {
                        "id": "env_1",
                        "seq": 3,
                        "from": PEER["bot_id"],
                        "type": "chat.message",
                        "iat": 1794000000,
                    },
                    "type": "chat.message",
                    "payload": {"text": "hello from Jim"},
                },
            }
        ]
        service, runner = self.service([ok(payload)])
        fetched = service.fetch_inbox(10)
        self.assertEqual(runner.calls[0]["argv"][-2:], ["--max", "10"])
        self.assertEqual(len(fetched), 1)
        self.assertEqual(fetched[0]["text"], "hello from Jim")
        self.assertEqual(fetched[0]["sender"], PEER["bot_id"])
        self.assertEqual(fetched[0]["seq"], 3)
        self.assertEqual(fetched[0]["envelope_id"], "env_1")
        self.assertEqual(fetched[0]["received_at"], 1794000000)

        cache = service.inbox(10)
        self.assertEqual(cache, fetched)
        self.assertEqual(len(runner.calls), 1)

        cache_path = self.home / "default" / "inbox-cache.json"
        self.assertTrue(cache_path.is_file())
        self.assertEqual(stat.S_IMODE(cache_path.stat().st_mode), 0o600)

    def test_inbox_cache_persists_across_instances(self):
        service, _ = self.service(
            [ok([{"mail_id": "mail_1", "message": {"payload": {"text": "persisted"}}}])]
        )
        service.fetch_inbox()
        other, runner = self.service([])
        self.assertEqual(other.inbox()[0]["text"], "persisted")
        self.assertEqual(runner.calls, [])

    def test_fetch_inbox_deduplicates_same_message(self):
        payload = [{"mail_id": "mail_1", "message": {"payload": {"text": "once"}}}]
        service, _ = self.service([ok(payload), ok(payload)])
        service.fetch_inbox()
        service.fetch_inbox()
        self.assertEqual(len(service.inbox(100)), 1)

    def test_inbox_cache_is_capped(self):
        settings = []
        for index in range(505):
            settings.append(
                {
                    "mail_id": f"mail_{index}",
                    "message": {
                        "payload": {"text": "x"},
                        "envelope": {"id": f"env_{index}", "seq": index},
                    },
                }
            )
        service, _ = self.service([])
        normalized = [service._normalize_inbox_item(item) for item in settings]
        service._merge_cache([item for item in normalized if item])
        cached = service.inbox(100)
        self.assertEqual(len(cached), 100)
        raw = json.loads(
            (self.home / "default" / "inbox-cache.json").read_text(encoding="utf-8")
        )
        self.assertEqual(len(raw["messages"]), 500)

    def test_inbox_cache_ignores_corrupt_file(self):
        cache_path = self.home / "default" / "inbox-cache.json"
        cache_path.write_text("{not json", encoding="utf-8")
        service, _ = self.service([])
        self.assertEqual(service.inbox(), [])

    def test_inbox_cache_ignores_symlink(self):
        outside = self.base / "outside-cache.json"
        outside.write_text('{"messages":[{"mail_id":"x"}]}', encoding="utf-8")
        cache_path = self.home / "default" / "inbox-cache.json"
        cache_path.symlink_to(outside)
        service, _ = self.service([])
        self.assertEqual(service.inbox(), [])

    def test_inbox_normalizes_notices_errors_and_drops_payload(self):
        payload = [
            {
                "mail_id": "mail_2",
                "kind": "notice",
                "federation_id": FED,
                "notice": {
                    "type": "federation.revoked",
                    "detail": {"federation_id": FED},
                },
            },
            {
                "mail_id": "mail_3",
                "kind": "message",
                "federation_id": FED,
                "error": {"code": "signature_invalid", "message": "bad signature"},
            },
        ]
        service, _ = self.service([ok(payload)])
        messages = service.fetch_inbox(10)
        self.assertEqual(messages[0]["type"], "federation.revoked")
        self.assertIn("notice", messages[0])
        self.assertEqual(
            messages[0]["notice"]["detail"]["federation_id"], FED
        )
        self.assertTrue(messages[0]["text"])
        self.assertEqual(messages[1]["kind"], "error")
        self.assertEqual(messages[1]["error"]["code"], "signature_invalid")
        self.assertNotIn("payload", messages[0])

    def test_inbox_unexpected_shape(self):
        service, _ = self.service([ok({"messages": "nope"})])
        with self.assertRaises(fed.FederationError) as caught:
            service.fetch_inbox()
        self.assertEqual(caught.exception.code, "bfed_error")

    def test_revoke_reports_real_cli_result(self):
        service, runner = self.service(
            [ok({"revoked": True, "purged_messages": 4, "cancelled_offers": 2})]
        )
        result = service.revoke(FED)
        self.assertEqual(result["status"], "revoked")
        self.assertEqual(result["federation_id"], FED)
        self.assertEqual(result["purged_messages"], 4)
        self.assertEqual(result["cancelled_offers"], 2)
        self.assertIn("revoke", runner.calls[0]["argv"])
        self.assertIn(FED, runner.calls[0]["argv"])

    def test_revoke_accepts_real_cli_purge_shape(self):
        # bfed 0.1.0 prints {purged_messages, cancelled_offers} with no status.
        service, _ = self.service([ok({"purged_messages": 0, "cancelled_offers": 0})])
        result = service.revoke(FED)
        self.assertEqual(result["status"], "revoked")
        self.assertEqual(result["purged_messages"], 0)

    def test_revoke_unknown_shape_is_not_fabricated(self):
        service, _ = self.service([ok({"ok": True})])
        result = service.revoke(FED)
        self.assertEqual(result["status"], "unknown")
        self.assertNotIn("purged_messages", result)

    def test_revoke_explicit_false_is_not_fabricated(self):
        service, _ = self.service([ok({"revoked": False, "purged_messages": 0})])
        self.assertEqual(service.revoke(FED)["status"], "unknown")

    def test_revoke_rejects_bad_id(self):
        service, runner = self.service()
        with self.assertRaises(fed.FederationError) as caught:
            service.revoke("fed_bad")
        self.assertEqual(caught.exception.code, "invalid_federation")
        self.assertEqual(runner.calls, [])


class TestLockAndBinary(ServiceTestCase):
    def test_service_timeout_is_below_the_host_timeout(self):
        self.assertEqual(fed._DEFAULT_TIMEOUT, 45.0)
        service, runner = self.service([ok([])])
        service.list_peers()
        self.assertEqual(runner.calls[0]["timeout"], 45.0)

    @unittest.skipIf(fed.fcntl is None, "POSIX file locking only")
    def test_lock_contention_is_a_retryable_timeout(self):
        import fcntl

        lock_path = self.home / "default" / ".bfed.lock"
        holder = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        self.addCleanup(os.close, holder)
        fcntl.flock(holder, fcntl.LOCK_EX)
        service, runner = self.service([ok([])])
        with mock.patch.object(fed, "_LOCK_TIMEOUT", 0.2):
            with self.assertRaises(fed.FederationError) as caught:
                service.list_peers()
        self.assertEqual(caught.exception.code, "timeout")
        self.assertTrue(caught.exception.retryable)
        self.assertEqual(runner.calls, [])

    @unittest.skipIf(fed.fcntl is None, "POSIX file locking only")
    def test_lock_is_released_after_a_call(self):
        import fcntl

        service, _ = self.service([ok([]), ok([])])
        service.list_peers()
        # A separate descriptor can acquire immediately after return.
        lock_path = self.home / "default" / ".bfed.lock"
        descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            os.close(descriptor)

    def test_binary_must_be_an_absolute_regular_executable(self):
        service, _ = self.service()
        resolved = service._resolve_binary()
        self.assertTrue(os.path.isabs(resolved))
        self.assertEqual(resolved, os.path.realpath(self.bin))

        directory, _ = self.service(bfed_bin=str(self.base))
        self.assertIsNone(directory._resolve_binary())

        plain = self.base / "plain"
        plain.write_text("not executable", encoding="utf-8")
        plain.chmod(0o644)
        not_executable, _ = self.service(bfed_bin=str(plain))
        self.assertIsNone(not_executable._resolve_binary())

    def test_binary_symlink_resolves_to_absolute_target(self):
        link = self.base / "bfed-link"
        link.symlink_to(self.bin)
        service, _ = self.service(bfed_bin=str(link))
        self.assertEqual(service._resolve_binary(), os.path.realpath(self.bin))

    def test_bare_binary_name_resolves_through_path(self):
        with mock.patch.dict(os.environ, {"PATH": str(self.base)}, clear=False):
            service, _ = self.service(bfed_bin="bfed")
            self.assertEqual(service._resolve_binary(), os.path.realpath(self.bin))

    def test_invalid_explicit_binary_is_missing_even_with_a_runner(self):
        service, runner = self.service(bfed_bin=str(self.base / "missing"))
        self.assertFalse(service.bfed_available())
        with self.assertRaises(fed.FederationError) as caught:
            service.list_peers()
        self.assertEqual(caught.exception.code, "bfed_missing")
        self.assertEqual(runner.calls, [])


class TestPluginApi(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)

        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        app = FastAPI()
        app.include_router(api.router, prefix="/api/plugins/bot-federation")
        self.client = TestClient(app)

        self.previous = api._service
        self.addCleanup(self.restore_service)

    def restore_service(self):
        api._service = self.previous

    def use_stub(self, stub):
        api._service = stub

    def test_module_uses_same_service_class(self):
        self.assertIs(api.FederationService, fed.FederationService)
        self.assertIs(api.FederationError, fed.FederationError)

    def test_status_mapping_contract(self):
        expected = {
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
        for code, status in expected.items():
            with self.subTest(code=code):
                self.assertEqual(api.http_status_for_code(code), status)
        self.assertEqual(api.http_status_for_code("unknown"), 503)

    def test_structured_error_bodies_and_cache_header(self):
        cases = [
            ("invalid_target", 400),
            ("human_approval_required", 409),
            ("bfed_missing", 424),
            ("rate_limited", 429),
            ("timeout", 503),
            ("bfed_error", 503),
        ]
        for code, expected_status in cases:
            with self.subTest(code=code):

                class Stub:
                    def status(self):
                        raise fed.FederationError(
                            code,
                            "a safe message",
                            retryable=True,
                            details={"operation": "status"},
                        )

                self.use_stub(Stub())
                response = self.client.get("/api/plugins/bot-federation/status")
                self.assertEqual(response.status_code, expected_status)
                self.assertEqual(response.headers["cache-control"], "no-store")
                body = response.json()
                self.assertEqual(set(body), {"error"})
                self.assertEqual(body["error"]["code"], code)
                self.assertEqual(body["error"]["message"], "a safe message")
                self.assertTrue(body["error"]["retryable"])
                self.assertEqual(body["error"]["details"], {"operation": "status"})

    def test_invite_route_shape_and_cache_header(self):
        invite = {
            "invite_id": "inv_test",
            "token": TOKEN,
            "link": "https://relay.example/accept#invite=" + TOKEN,
            "expires_at": 4102444800,
            "terms": {"grant": ["chat.send"], "request": ["chat.send"]},
        }

        class Stub:
            def create_invite(self, target, label):
                self.seen = (target, label)
                return invite

        stub = Stub()
        self.use_stub(stub)
        response = self.client.post(
            "/api/plugins/bot-federation/invites",
            json={"target": ACCOUNT, "label": "Jim"},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.json(), invite)
        self.assertEqual(stub.seen, (ACCOUNT, "Jim"))

    def test_preview_route(self):
        preview = {
            "inviter_account_id": ACCOUNT,
            "terms": {"grant": ["chat.send"], "request": ["chat.send"]},
            "expires_at": 4102444800,
            "addressed_to": "acct_hermesagent01",
            "owner_key_assurance": "owner_key",
        }

        class Stub:
            def preview_invite(self, code):
                self.seen = code
                return preview

        stub = Stub()
        self.use_stub(stub)
        response = self.client.post(
            "/api/plugins/bot-federation/invites/preview", json={"code": TOKEN}
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), preview)
        self.assertEqual(stub.seen, TOKEN)

    def test_accept_route_requires_confirm(self):
        class Stub:
            def accept_invite(self, *args, **kwargs):
                raise AssertionError("accept must not run without confirm")

        self.use_stub(Stub())
        # A body with no code is a malformed request (400 invalid_code); once
        # a code is present, a missing/false confirm is the 409 safety gate.
        response = self.client.post(
            "/api/plugins/bot-federation/invites/accept", json={}
        )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.json()["error"]["code"], "invalid_code")
        for body in ({"code": TOKEN}, {"code": TOKEN, "confirm": False}):
            with self.subTest(body=body):
                response = self.client.post(
                    "/api/plugins/bot-federation/invites/accept", json=body
                )
                self.assertEqual(response.status_code, 409)
                self.assertEqual(
                    response.json()["error"]["code"], "human_approval_required"
                )
                self.assertEqual(response.headers["cache-control"], "no-store")

    def test_accept_route_rejects_non_boolean_confirm(self):
        class Stub:
            def accept_invite(self, *args, **kwargs):
                raise AssertionError("accept must not run")

        self.use_stub(Stub())
        response = self.client.post(
            "/api/plugins/bot-federation/invites/accept",
            json={"code": TOKEN, "confirm": "true"},
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["error"]["code"], "human_approval_required")

    def test_accept_route_returns_real_status(self):
        class Stub:
            def accept_invite(self, code, grants=None, accepts=None):
                self.seen = (code, grants, accepts)
                return {
                    "status": "unknown",
                    "federation_id": FED,
                    "peer": PEER,
                    "safety_number": SAFETY,
                    "may_use": ["chat.send"],
                    "token": "must-not-leak",
                }

        stub = Stub()
        self.use_stub(stub)
        response = self.client.post(
            "/api/plugins/bot-federation/invites/accept",
            json={
                "code": TOKEN,
                "confirm": True,
                "grants": ["chat.send"],
                "accepts": ["chat.send"],
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {
                "status": "unknown",
                "federation_id": FED,
                "peer": PEER,
                "safety_number": SAFETY,
            },
        )
        self.assertEqual(stub.seen, (TOKEN, ["chat.send"], ["chat.send"]))
        self.assertNotIn("must-not-leak", response.text)

    def test_revoke_route_requires_confirm_and_returns_real_shape(self):
        class Stub:
            def revoke(self, federation_id):
                self.seen = federation_id
                return {
                    "status": "revoked",
                    "federation_id": federation_id,
                    "purged_messages": 3,
                }

        stub = Stub()
        self.use_stub(stub)
        response = self.client.post(
            f"/api/plugins/bot-federation/federations/{FED}/revoke", json={}
        )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["error"]["code"], "human_approval_required")

        response = self.client.post(
            f"/api/plugins/bot-federation/federations/{FED}/revoke",
            json={"confirm": True},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {"status": "revoked", "federation_id": FED, "purged_messages": 3},
        )
        self.assertEqual(stub.seen, FED)

    def test_message_and_inbox_routes(self):
        class Stub:
            def send(self, federation_id, text):
                self.sent = (federation_id, text)
                return {"envelope_id": "env_1", "seq": 9, "extra": "drop"}

            def inbox(self, maximum):
                self.maximum = maximum
                return [{"text": "cached"}]

            def fetch_inbox(self, maximum):
                self.fetched = maximum
                return [{"text": "fresh"}]

        stub = Stub()
        self.use_stub(stub)

        response = self.client.post(
            f"/api/plugins/bot-federation/federations/{FED}/messages",
            json={"text": "hello"},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"envelope_id": "env_1", "seq": 9})
        self.assertEqual(stub.sent, (FED, "hello"))

        response = self.client.get(
            "/api/plugins/bot-federation/inbox", params={"max": 7}
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"messages": [{"text": "cached"}]})
        self.assertEqual(stub.maximum, 7)
        self.assertFalse(hasattr(stub, "fetched"))

        response = self.client.post(
            "/api/plugins/bot-federation/inbox/fetch", params={"max": 3}
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"messages": [{"text": "fresh"}]})
        self.assertEqual(stub.fetched, 3)

    def test_health_and_setup_routes(self):
        class Stub:
            def health(self):
                return {"ok": True, "bfed": True, "identity": True}

            def setup_instructions(self):
                return {"ready": True, "steps": []}

        self.use_stub(Stub())
        health = self.client.get("/api/plugins/bot-federation/health")
        self.assertEqual(
            health.json(), {"ok": True, "bfed": True, "identity": True}
        )
        setup = self.client.get("/api/plugins/bot-federation/setup")
        self.assertEqual(setup.json(), {"ready": True, "steps": []})

    def test_status_never_contains_an_invite_token(self):
        home = self.base / "home"
        (home / "default").mkdir(parents=True)
        identity = home / "default" / "identity.json"
        identity.write_text(
            json.dumps(
                {
                    "bot_id": "bot_vyse4l3mq3mw2vtczrkx7x6z6q",
                    "account_id": "acct_hermesagent01",
                    "relay_url": "https://relay.example",
                }
            ),
            encoding="utf-8",
        )
        identity.chmod(0o600)
        binary = self.base / "bfed"
        binary.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        binary.chmod(0o755)
        runner = FakeRunner([ok(invite_payload()), ok([])])
        api._service = fed.FederationService(
            bfed_home=str(home), bfed_bin=str(binary), runner=runner
        )
        created = self.client.post(
            "/api/plugins/bot-federation/invites",
            json={"target": ACCOUNT},
        )
        self.assertEqual(created.status_code, 200)
        self.assertEqual(created.json()["token"], TOKEN)

        status = self.client.get("/api/plugins/bot-federation/status")
        self.assertEqual(status.status_code, 200)
        self.assertEqual(status.headers["cache-control"], "no-store")
        self.assertNotIn(TOKEN, status.text)
        self.assertNotIn("invite=", status.text)
        self.assertTrue(status.json()["pending"][0]["has_code"])

    def test_status_route_strips_tokens_from_a_regressed_status(self):
        class Stub:
            def status(self):
                return {
                    "identity": None,
                    "peers": [],
                    "pending": [
                        {
                            "invite_id": "inv_test",
                            "token": TOKEN,
                            "link": "https://relay.example/accept#invite=" + TOKEN,
                        }
                    ],
                    "setup": {},
                    "bfed": True,
                }

        self.use_stub(Stub())
        response = self.client.get("/api/plugins/bot-federation/status")
        self.assertEqual(response.status_code, 200)
        self.assertNotIn(TOKEN, response.text)
        self.assertNotIn("token", response.text)
        self.assertNotIn("link", response.text)
        self.assertTrue(response.json()["pending"][0]["has_code"])

    def test_status_route_passes_bot_class_through(self):
        bot_class = {
            "enrolled": True,
            "generation": 3,
            "capabilities": ["relay.invite.accept"],
            "peers": [],
        }

        class Stub:
            def status(self):
                return {
                    "identity": None,
                    "peers": [],
                    "pending": [],
                    "setup": {},
                    "bfed": True,
                    "bot_class": bot_class,
                }

        self.use_stub(Stub())
        response = self.client.get("/api/plugins/bot-federation/status")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["bot_class"], bot_class)

    def test_pydantic_validation_uses_contract_error_shape(self):
        class Stub:
            pass

        self.use_stub(Stub())
        cases = [
            ("/api/plugins/bot-federation/invites", {}, "invalid_target"),
            (
                "/api/plugins/bot-federation/invites",
                {"target": ACCOUNT, "label": "x" * 121},
                "invalid_target",
            ),
            (
                "/api/plugins/bot-federation/invites/preview",
                {"code": ""},
                "invalid_code",
            ),
            (
                f"/api/plugins/bot-federation/federations/{FED}/messages",
                {"text": ""},
                "invalid_message",
            ),
            (
                f"/api/plugins/bot-federation/federations/{FED}/messages",
                {"text": "x" * 8001},
                "invalid_message",
            ),
        ]
        for path, body, code in cases:
            with self.subTest(path=path, code=code):
                response = self.client.post(path, json=body)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.headers["cache-control"], "no-store")
                payload = response.json()
                self.assertEqual(set(payload), {"error"})
                self.assertEqual(payload["error"]["code"], code)
                self.assertTrue(payload["error"]["message"])
                self.assertIn("fields", payload["error"]["details"])

    def test_inbox_max_query_validation(self):
        class Stub:
            def inbox(self, maximum):
                return []

        self.use_stub(Stub())
        for value in (0, 101):
            with self.subTest(value=value):
                response = self.client.get(
                    "/api/plugins/bot-federation/inbox", params={"max": value}
                )
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json()["error"]["code"], "invalid_message")


class TestAgentTools(unittest.TestCase):
    def runtime(self, service):
        class Runtime:
            def __init__(self, wrapped):
                self._service = wrapped

            def service(self):
                return self._service

        return Runtime(service)

    def call(self, name, handler, service, args):
        wrapped = tools_module._make_handler(self.runtime(service), name, handler)
        return json.loads(wrapped(args))

    def test_tool_names_include_invite_accept_revoke(self):
        self.assertEqual(
            set(tools_module.TOOL_NAMES),
            {
                "federation_connections",
                "federation_send",
                "federation_inbox",
                "federation_invite",
                "federation_accept",
                "federation_revoke",
            },
        )

    def test_register_tools_registers_exactly_six(self):
        registered = []

        class Context:
            def register_tool(self, **kwargs):
                registered.append(kwargs)

        with mock.patch.object(tools_module, "_Runtime", lambda: object()):
            tools_module.register_tools(Context())
        self.assertEqual(len(registered), 6)
        self.assertEqual(
            {item["name"] for item in registered},
            {
                "federation_connections",
                "federation_send",
                "federation_inbox",
                "federation_invite",
                "federation_accept",
                "federation_revoke",
            },
        )
        self.assertEqual({item["name"] for item in registered}, set(tools_module.TOOL_NAMES))

    def test_invite_passes_target_and_label_to_service(self):
        class Service:
            def __init__(self, label=None):
                self.label = label
                self.seen = None

            def create_invite(self, target, label=None):
                self.seen = (target, label)
                return {
                    "invite_id": "inv_1",
                    "token": TOKEN,
                    "link": "https://relay.example/accept#invite=" + TOKEN,
                    "expires_at": 1700000000,
                    "terms": {"grant": ["chat.send"], "request": ["chat.send"]},
                }

        service = Service()
        result = self.call(
            "federation_invite",
            tools_module._invite,
            service,
            {"to": "acct_target"},
        )
        self.assertTrue(result["ok"])
        self.assertEqual(service.seen, ("acct_target", None))
        self.assertEqual(result["invite_id"], "inv_1")
        self.assertEqual(result["token"], TOKEN)
        self.assertEqual(result["link"], "https://relay.example/accept#invite=" + TOKEN)
        self.assertEqual(result["expires_at"], 1700000000)
        self.assertEqual(result["terms"], {"grant": ["chat.send"], "request": ["chat.send"]})

        labeled = Service()
        self.call(
            "federation_invite",
            tools_module._invite,
            labeled,
            {"to": "acct_target", "label": "Peer bot"},
        )
        self.assertEqual(labeled.seen, ("acct_target", "Peer bot"))

    def test_invite_validates_arguments(self):
        class Service:
            def create_invite(self, target, label=None):
                raise AssertionError("invalid arguments must not reach the service")

        for args in ({}, {"to": ""}, {"to": "x" * 201}, {"to": ACCOUNT, "label": "x" * 81}):
            with self.subTest(args=args):
                result = self.call(
                    "federation_invite", tools_module._invite, Service(), args
                )
                self.assertFalse(result["ok"])
                self.assertEqual(result["error"]["code"], "invalid_target")

    def test_accept_calls_service_and_passes_code(self):
        class Service:
            def __init__(self):
                self.seen = None

            def accept_invite(self, code):
                self.seen = code
                return {
                    "federation_id": FED,
                    "status": "active",
                    "peer": {"account_id": ACCOUNT},
                }

        service = Service()
        result = self.call(
            "federation_accept",
            tools_module._accept,
            service,
            {"code": TOKEN},
        )
        self.assertTrue(result["ok"])
        self.assertEqual(service.seen, TOKEN)
        self.assertEqual(result["federation_id"], FED)
        self.assertEqual(result["status"], "active")

    def test_accept_surfaces_human_approval_required(self):
        class Service:
            def accept_invite(self, code):
                raise fed.FederationError(
                    "human_approval_required",
                    "needs passkey",
                    details={"next_step": "browser_passkey_approval"},
                )

        result = self.call(
            "federation_accept",
            tools_module._accept,
            Service(),
            {"code": TOKEN},
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["code"], "human_approval_required")
        self.assertEqual(result["error"]["details"]["next_step"], "browser_passkey_approval")

    def test_accept_validates_code_bounds(self):
        class Service:
            def accept_invite(self, code):
                raise AssertionError("invalid arguments must not reach the service")

        for args in ({}, {"code": ""}, {"code": "x" * 2049}):
            with self.subTest(args=args):
                result = self.call(
                    "federation_accept", tools_module._accept, Service(), args
                )
                self.assertFalse(result["ok"])
                self.assertEqual(result["error"]["code"], "invalid_code")

    def test_revoke_rejects_malformed_id_without_calling_service(self):
        class Service:
            def revoke(self, federation_id):
                raise AssertionError("malformed federation id must not reach the service")

        for bad_id in ("", "fed_bad", "acct_waa2wvnome42", "fed_short", None):
            with self.subTest(federation_id=bad_id):
                result = self.call(
                    "federation_revoke",
                    tools_module._revoke,
                    Service(),
                    {"federation_id": bad_id},
                )
                self.assertFalse(result["ok"])
                self.assertEqual(result["error"]["code"], "invalid_federation")

    def test_revoke_calls_service_and_returns_result(self):
        class Service:
            def __init__(self):
                self.seen = None

            def revoke(self, federation_id):
                self.seen = federation_id
                return {
                    "federation_id": federation_id,
                    "status": "revoked",
                    "purged_messages": 2,
                    "cancelled_offers": 1,
                }

        service = Service()
        result = self.call(
            "federation_revoke",
            tools_module._revoke,
            service,
            {"federation_id": FED},
        )
        self.assertTrue(result["ok"])
        self.assertEqual(service.seen, FED)
        self.assertEqual(result["federation_id"], FED)
        self.assertEqual(result["status"], "revoked")
        self.assertEqual(result["purged_messages"], 2)
        self.assertEqual(result["cancelled_offers"], 1)

    def test_connections_reads_status_once(self):
        class Service:
            def __init__(self):
                self.calls = 0

            def status(self):
                self.calls += 1
                return {
                    "identity": {"account_id": "acct_hermesagent01"},
                    "peers": [{"federation_id": FED, "status": "active"}],
                    "pending": [
                        {
                            "invite_id": "inv_1",
                            "has_code": True,
                            "token": TOKEN,
                            "link": "https://relay.example/accept#invite=" + TOKEN,
                        }
                    ],
                    "setup": {},
                    "bfed": True,
                }

        service = Service()
        result = self.call(
            "federation_connections", tools_module._connections, service, {}
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["count"], 1)
        self.assertEqual(service.calls, 1)
        self.assertEqual(result["pending"][0]["has_code"], True)
        self.assertNotIn(TOKEN, json.dumps(result))
        self.assertNotIn("token", result["pending"][0])
        self.assertIsNone(result["bot_class"])

    def test_connections_carries_bot_class_state(self):
        class Service:
            def __init__(self, bot_class):
                self._bot_class = bot_class

            def status(self):
                return {
                    "identity": {"account_id": "acct_hermesagent01"},
                    "peers": [],
                    "pending": [],
                    "setup": {},
                    "bfed": True,
                    "bot_class": self._bot_class,
                }

        enrolled = {
            "enrolled": True,
            "generation": 3,
            "expires_at": 1795000000000,
            "capabilities": ["relay.invite.accept"],
            "peers": [],
        }
        result = self.call(
            "federation_connections",
            tools_module._connections,
            Service(enrolled),
            {},
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["bot_class"], enrolled)

        result = self.call(
            "federation_connections",
            tools_module._connections,
            Service({"enrolled": False}),
            {},
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["bot_class"], {"enrolled": False})

    def test_connections_description_mentions_bot_class(self):
        spec = next(
            item
            for item in tools_module.TOOL_SPECS
            if item["name"] == "federation_connections"
        )
        self.assertEqual(spec["description"], tools_module._CONNECTIONS_DESCRIPTION)
        self.assertIn("bot-class", spec["description"])
        self.assertIn("headlessly", spec["description"])

    def test_inbox_reads_only_the_cache(self):
        class Service:
            def __init__(self):
                self.maximum = None

            def inbox(self, max_messages=25):
                self.maximum = max_messages
                return [{"text": "cached"}]

            def fetch_inbox(self, max_messages=25):
                raise AssertionError("the agent tool must never drain the relay")

        service = Service()
        result = self.call(
            "federation_inbox", tools_module._inbox, service, {"max_messages": 5}
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["source"], "cache")
        self.assertEqual(result["count"], 1)
        self.assertEqual(service.maximum, 5)

    def test_inbox_bounds(self):
        class Service:
            def inbox(self, max_messages=25):
                return []

        for value in (0, 101, True, "5"):
            with self.subTest(value=value):
                result = self.call(
                    "federation_inbox",
                    tools_module._inbox,
                    Service(),
                    {"max_messages": value},
                )
                self.assertFalse(result["ok"])
                self.assertEqual(result["error"]["code"], "invalid_message")

    def test_send_passes_input_through_and_validates(self):
        class Service:
            def send(self, federation_id, text):
                self.seen = (federation_id, text)
                return {"envelope_id": "env_1", "seq": 2}

        service = Service()
        result = self.call(
            "federation_send",
            tools_module._send,
            service,
            {"federation_id": FED, "text": "hello"},
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["envelope_id"], "env_1")
        self.assertEqual(service.seen, (FED, "hello"))

        bad = self.call(
            "federation_send",
            tools_module._send,
            Service(),
            {"federation_id": "fed_bad", "text": "hello"},
        )
        self.assertEqual(bad["error"]["code"], "invalid_federation")

    def test_tool_errors_are_json_and_redacted(self):
        class Service:
            def status(self):
                raise fed.FederationError(
                    "bfed_error", f"failed with {TOKEN}", details={"token": TOKEN}
                )

        result = self.call(
            "federation_connections", tools_module._connections, Service(), {}
        )
        self.assertFalse(result["ok"])
        self.assertNotIn(TOKEN, json.dumps(result))


if __name__ == "__main__":
    unittest.main(verbosity=2)
