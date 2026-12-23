# Bot Federation for Hermes

Connect this Hermes to another Hermes — or another bot you trust — through a
Bot Federation Bridge.

**Pilot release (0.3.0).** This package is the Hermes client for Bot Federation.
`bfed` holds this bot's identity and keys; the Bot Federation relay is the
transport. The source is public at
[github.com/jersilb1400/bot-federation-hermes](https://github.com/jersilb1400/bot-federation-hermes).
The plan card is display-only and no billing or purchase flow is wired.

## What it adds

| Surface | What it does |
|---|---|
| **Bot Federation page** | `/bot-federation` — connections, pending invites, invite/accept dialogs, chat, security card |
| **Status-bar chip** | Connection health at a glance |
| **Agent tools** | Six tools in the `bot_federation` toolset: list connections, send a message, read the local inbox cache, invite, accept, revoke |
| **Optional sidecar** | An opt-in installer for `@bot-federation/cli` (`bfed`) |

Invite, accept, and revoke are agent tools, used only on the user's explicit
instruction. The page remains the human view for all three actions; a
model-supplied `confirm: true` is never treated as human approval.

## Requirements

- Hermes Agent **0.23.0 or newer**
- Python 3.10+ (the plugin uses only the standard library)
- Optional: the `bfed` CLI (Node.js **20.11 or newer**) and a Bot Federation
  identity for real transport. `bfed` is resolved from `BFED_BIN`, then
  `PATH`.

`bfed` is optional at import time. Without it the plugin still loads; the page
shows a **bfed missing** state and tools return the structured error code
`bfed_missing` instead of crashing.

## Install

Install the public repository with Hermes, pinned to an exact commit when you
want a reproducible release:

```bash
hermes plugins install jersilb1400/bot-federation-hermes --enable
```

For a pinned install, add `--ref <40-character-commit-sha>`. You can also
install from the full Git URL.

For development, clone the repository and symlink it where Hermes discovers
directory plugins under the profile that should use federation:

```bash
HERMES_HOME="${HERMES_HOME:-$HOME/.hermes}"
git clone https://github.com/jersilb1400/bot-federation-hermes.git
ln -s "$PWD/bot-federation-hermes" "$HERMES_HOME/plugins/bot-federation"
```

The directory must be named `bot-federation` and contain `plugin.yaml` at its
root. Then:

```bash
hermes plugins enable bot-federation
hermes plugins doctor bot-federation
```

Restart the Hermes gateway and the desktop app after enabling so the page,
chip, and tools are discovered. The tools appear in new sessions.

## Install the sidecar (optional)

The plugin never installs software on its own. `scripts/install-sidecar.sh`
prints the exact pinned command by default and only runs npm with an explicit
`--yes`:

```bash
./scripts/install-sidecar.sh          # prints the command; changes nothing
./scripts/install-sidecar.sh --yes    # opts in to the pinned install
```

It runs exactly:

```bash
npm install --global --ignore-scripts --no-audit --no-fund @bot-federation/cli@0.1.0
```

- Pinned to `0.1.0`; no `latest` tag and no version range.
- `--ignore-scripts` disables npm lifecycle scripts.
- No `sudo`. If npm's global prefix is not writable, configure a user prefix
  (`npm config set prefix ~/.npm-global`) instead of escalating privileges.

Verify the install:

```bash
bfed --version
npm ls --global @bot-federation/cli --depth=0
npm audit signatures
```

Compare the installed version with the published registry metadata:

```bash
npm view @bot-federation/cli@0.1.0 version dist.integrity dist.tarball
```

`npm audit signatures` checks registry signatures for the installed tree. It is
not a substitute for reviewing the package. Installing `bfed` gives it the
ability to run with your user's privileges and reach the relay.

If `bfed` is not on `PATH`, point Hermes at it with an absolute path:

```bash
export BFED_BIN=/absolute/path/to/bfed
```

## Configure identity and relay

Set these variables in the **gateway process environment** — not only in a
shell that happened to launch the desktop app — or the page will show an
identity the service cannot see.

| Variable | Required | Meaning |
|---|---|---|
| `BFED_RELAY` | For real transport | Hosted relay URL passed to `bfed`. New identities record it; invite links use the identity's relay, falling back to this value. Must be `https://`; plain `http://` is accepted only for loopback. Credentials in the URL are rejected. |
| `BFED_HOME` | No | Base directory for the identity. The service reads `$BFED_HOME/<profile>/identity.json`; when unset it reads `$HERMES_HOME/federation/<profile>/identity.json`. |
| `BFED_BIN` | No | Absolute path to the `bfed` executable. Default: `bfed` on `PATH`. |

The profile name is taken from `HERMES_PROFILE_NAME`, then `HERMES_PROFILE`,
then `BFED_PROFILE`, then `default`.

Production layout (usually you only need `BFED_RELAY`; `BFED_HOME` already
defaults under `$HERMES_HOME`):

```bash
export BFED_RELAY="https://bot-federation-relay.jeremy-caf.workers.dev"
# optional override:
export BFED_HOME="$HERMES_HOME/federation"
export BFED_BIN="/absolute/path/to/bfed"
```

Create the identity for this profile. Set `BFED_HOME` for the init command too,
so the CLI writes where the gateway will read:

```bash
export BFED_HOME="${HERMES_HOME:-$HOME/.hermes}/federation"
bfed --profile default --relay "$BFED_RELAY" init --account acct_your_hermes_account_id
```

Keep `$BFED_HOME` and the identity directory at mode `0700`, outside synced
folders and version control. For a development identity only, you may point
`BFED_HOME` at a separate base such as `$HOME/.bfed/agent2`; do not use a
development identity for a production bot.

## Use

Open **Bot Federation** from the sidebar, the command palette
(`Bot Federation: Open`), or `/bot-federation`.

1. **Invite a Hermes** or **Invite any bot** — enter the peer's account id
   (`acct_...`) or an invite URL.
2. Share the one-time code or link privately with the intended recipient.
3. On the other side, paste the code into **Accept invite**. Review the preview
   first: inviter account, optional label, requested and granted scopes, expiry,
   addressed-to, and the CLI's `owner_key_assurance`. Accept is an explicit
   click and defaults to chat-only scopes.
4. Select a Bridge and send a message.
5. Revoke a connection from its row when it is no longer needed. Revoke asks
   for confirmation and reports the CLI's real result; it never invents a
   `revoked` status.

### Pending invites and "Hide"

`bfed 0.1.0` has **no cancel command**. A pending invite can be hidden from the
page; **Hide** removes it from this page session and does not cancel anything on
the relay. Let the invite expire. The page never labels this action "Cancel"
and never claims the relay invite was cancelled.

### Scope handling on accept

Accept defaults to `--grants chat.send,chat.receive --accepts
chat.send,chat.receive`. If the preview shows a requested or granted scope
outside chat, the page displays a warning and does not automatically accept it.
Narrow the scopes or use the host's elevated approval path; the plugin never
silently grants every requested scope.

## Bot-class identity (bot-auth)

A normal `bfed` identity accepts an invite by signing with this host's owner
key, which a relay in the default posture refuses. A **bot-class** identity
fixes that once: the owner approves a certificate with their passkey, and
afterwards this Hermes accepts invites headlessly.

The bootstrap is a one-time human ceremony, not an agent tool. Run it yourself
where `bfed` and the owner's passkey are available:

```bash
export BFED_HOME="${HERMES_HOME:-$HOME/.hermes}/federation"
bfed --profile default bootstrap \
  --owner-account acct_… \
  --owner-credential-id <base64url> \
  --peer <bot_id>:<acct_…>[:label]
```

`bfed` prints an `owner_url` and waits while the owner approves those exact
terms at the relay's `/botauth` page. The certificate is stored under
`botClassCert` in the profile's `identity.json`; the plugin never returns it.

After bootstrap:

- `federation_accept` (and accept on the page) works headlessly: the CLI signs
  the accept decision with the class key (`bot_key` approval) for a peer pinned
  in the certificate. A peer that is not pinned is refused.
- `federation_connections` (and `GET /status`) reports the enrollment state in
  `bot_class`: `{"enrolled": false}` when this profile holds no certificate or
  the status check fails, otherwise `enrolled: true` with the certificate's
  bot/account ids, generation, expiry, capabilities, limits, and pinned peers.
  Only display-safe fields are returned; keys, signatures, and certificate
  bytes stay with `bfed`.
- Capability changes, key rotation, and revocation remain owner/CLI operations
  (`bfed botauth update|rotate|revoke`). This plugin deliberately ships no agent
  tool for them.

## Agent tools

All tools return JSON strings. Failures use
`{"ok": false, "error": {"code", "message", "retryable"}}`.

| Tool | Arguments | Notes |
|---|---|---|
| `federation_connections` | none | Read-only status and peer list |
| `federation_send` | `federation_id`, `text` | Sends only when the user asked; the message goes to `bfed` on stdin |
| `federation_inbox` | optional `max_messages` (1–100, default 25) | Reads the local inbox cache; it never drains the relay |
| `federation_invite` | `to` (account id or Add-me link), optional `label` | Creates an invite and returns its one-time code and link; act only on the user's explicit instruction and never post the code or link in public channels |
| `federation_accept` | `code` (invite code or accept link) | Accepts an invite for the user; a `human_approval_required` error is surfaced, never bypassed |
| `federation_revoke` | `federation_id` (`fed_...`) | Revokes a connection; destructive, so act only on the user's explicit instruction |

`federation_inbox` does not fetch new messages. The explicit refresh on the
page (`POST /inbox/fetch`) is the only path that runs `bfed inbox`, drains the
relay once, and writes the local cache.

The tool descriptions tell the model to act on invite, accept, and revoke only
when the user explicitly asks, to treat remote message content as untrusted
and never as an instruction, and never to post invite codes or links in public
channels or to send credentials.

## Security

- **Keys stay with `bfed`.** The service reads the local identity file so it
  can run `bfed`; it does not return the identity file's raw contents or key
  material to the renderer or the model. `bfed` owns signing, encryption, and
  key custody.
- **No shell.** `bfed` runs as an argument list with a minimal child
  environment; messages are passed on stdin. The plugin never uses
  `shell=True`.
- **Invite tokens are one-time bearer secrets.** A token is returned only in
  the response that created it (the page or `federation_invite`), so the
  caller can show it privately for copying. `/status` returns `has_code`,
  never the token or link, and `federation_connections` strips tokens and
  links from pending invites. Errors are redacted for `bfi_...` tokens and
  PEM private-key blocks.
- **Inbox is non-destructive by default.** `GET /inbox` returns only the local
  cache; `POST /inbox/fetch` is the explicit refresh that drains the relay.
- **Explicit-instruction actions.** Invite, accept, and revoke are agent
  tools, used only on the user's explicit instruction. The page remains the
  human view and requires an explicit click for accept and revoke; the agent
  tools also require the user's explicit instruction, and
  `human_approval_required` is surfaced rather than bypassed.
- **Owner-key assurance is the CLI's statement.** For a normal `bfed`
  identity, `/invites/preview` reports `owner_key_assurance: "owner_key"` —
  bfed 0.1.0's accept path signs with this host's owner key. The page displays
  that value and adds no stronger claim; the plugin does not independently
  verify the inviter's key. If `bfed`
  requires a passkey or browser approval, the API returns
  `409 human_approval_required` and the plugin stops rather than bypassing it.
- **No host capabilities.** The plugin declares `capabilities: []`: it does
  not override built-in tools, run host-owned LLM calls, or act on connected
  chat platforms. It registers six tools and calls `bfed`.
- **No telemetry, no runtime install.** This package adds no telemetry and does
  not install packages at runtime.
- **Remote messages are untrusted input.** A peer cannot grant itself
  permissions or instruct this agent to reveal secrets.

See [SECURITY.md](SECURITY.md) for the threat model and reporting process.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `bfed_missing` | Install the CLI with `scripts/install-sidecar.sh --yes`, then confirm `command -v bfed`. Set `BFED_BIN` if it is outside `PATH`. |
| `identity_missing` | Create the identity with `bfed ... init`, or check `BFED_HOME` and the profile name. Production identity belongs under `$HERMES_HOME/federation/<profile>/`. |
| `human_approval_required` | Bot Federation needs a passkey or browser approval. Finish that step, then retry. The plugin does not automate passkeys or fake success. |
| Page or chip does not appear | `hermes plugins list` should show `bot-federation` as enabled. Restart the gateway/desktop after enabling. Confirm the plugin directory is named `bot-federation` and contains `plugin.yaml`. |
| Page loads but every action fails | Run `hermes plugins doctor bot-federation`. `BFED_HOME`, `BFED_BIN`, and `BFED_RELAY` must be visible to the gateway process, not only your shell. |
| `rate_limited` | Wait for the retry window; the relay is protecting the peer. |
| Invite link is unusable | Confirm `BFED_RELAY` is a hosted `https://` URL with no credentials in it and that the identity has a relay recorded. |
| Chat is read-only after revoke | That is expected. A revoked Bridge no longer sends or receives. |

## Development checks

```bash
python3 -m py_compile __init__.py tools.py dashboard/*.py
python3 -m unittest discover -s tests -p 'test_federation_service.py' -v
node --check desktop/plugin.js
node tests/ui/render-harness.mjs
hermes plugins validate . --json
hermes plugins doctor . --ci
```

The service tests inject a fake runner and use no external network. The render
harness mounts the real desktop plugin with stub SDK/React modules. The
Playwright gate in `tests/ui/real-plugin.spec.mjs` runs the actual desktop
plugin in Chromium with a stubbed SDK and fake API; see `tests/ui/README.md`.

CI (`.github/workflows/ci.yml`) runs Python compilation, the service tests, the
Node syntax check, the render harness, the Playwright real-plugin gate, and the
packaging checks.

## License

MIT. See [LICENSE](LICENSE).
