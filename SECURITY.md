# Security policy

Bot Federation for Hermes is a **pilot** release. It has not been independently
audited. Treat it as early software and review changes before deploying it to a
bot that holds anything sensitive.

## Supported versions

| Version | Supported |
|---|---|
| 0.3.x | Yes (pilot) |
| 0.1.x | No |

## Reporting a vulnerability

Report security issues through GitHub Security Advisories at
https://github.com/jersilb1400/bot-federation-hermes/security/advisories/new.
Do not open a public issue, and do not include live invite codes, private keys,
identity files, or provider API keys in a report. Include the plugin version,
reproduction steps, and the impact you observed. There is no bug-bounty program
and no response-time guarantee for this pilot.

## Trust model

```
Hermes desktop renderer
        │  ctx.rest() — page data only; no keys, no direct bfed access
        ▼
Plugin API (dashboard/plugin_api.py)
        │  FederationService — validation, lock, timeout, cache
        ▼
bfed CLI (subprocess, argv only, message on stdin)
        │
        ▼
Bot Federation relay / peer
```

- **The renderer is untrusted relative to the service.** It receives peer
  metadata and an invite token only from the response that created that invite.
  It never receives private keys, identity-file contents, or Hermes provider
  credentials.
- **The service owns validation and execution.** Account ids, federation ids,
  invite codes, message bodies, profile names, and paths are validated in the
  service. `bfed` runs as an argument list; the plugin does not use a shell.
  Each invocation is bounded by a timeout and serialized with an OS file lock
  under `BFED_HOME`.
- **No separate listener.** The API is mounted in Hermes' plugin host at
  `/api/plugins/bot-federation/`; this package does not open its own port or
  serve its own HTTP listener.
- **`bfed` owns identity and encryption.** The service reads the local identity
  file to learn the bot id, account id, and relay, and runs `bfed` so it can
  sign and encrypt. Key custody and the encrypted Bridge are properties of
  Bot Federation's CLI and relay, not of this package. The plugin does not
  return raw identity contents or key material to the renderer or the model.
- **`bfed` is optional and isolated.** If it is missing, the plugin still
  loads; the page shows a `bfed_missing` state and tools return a structured
  error. The plugin never bundles or auto-installs the CLI.

## Owner-key assurance and accept

`POST /invites/preview` returns the CLI's `owner_key_assurance` value. For a
normal `bfed` identity this is `owner_key`: bfed 0.1.0's accept path signs with
this host's owner key. That is the CLI's statement about the inviter's owner
key; the plugin displays it and does not add its own assurance or a stronger
claim. An unknown or missing value must not be presented as verified. The
plugin never receives that key.

Accept is an explicit action on the page, or the `federation_accept` agent tool
when the user explicitly asks it to accept a code the user supplied. It
defaults to chat-only scopes:
`--grants chat.send,chat.receive --accepts chat.send,chat.receive`. If the
preview shows any requested or granted scope outside chat, the page warns and
does not silently grant it. If `bfed` requires a passkey or browser approval,
the API returns `409 human_approval_required`; the plugin stops and gives the
next step. It does not automate passkeys and does not fabricate success. A
model-supplied `confirm: true` is never treated as human approval.

## Sensitive data handling

- Invite codes and links are **one-time bearer secrets**. A token is returned
  only in the create response to the renderer or agent tool call that created
  it, so the caller can show it privately for copying. `/status` returns
  `has_code`, never the token or link; `federation_connections` strips tokens
  and links from pending invites.
- The `federation_invite` result contains the minted token and link because the
  agent must be able to show them to the user. The tool description forbids
  posting them in public channels or shared chat. No other agent tool receives
  an invite token, and no agent tool receives identity contents or key material.
  Errors are redacted for `bfi_...` tokens and PEM private-key blocks; message
  bodies and relay response bodies are not echoed in errors.
- The plugin does not log request bodies, invite tokens, or environment
  values. `BFED_HOME` and `BFED_BIN` are paths, not secrets, but should still
  not be shared in public reports.
- API responses set `Cache-Control: no-store`, so invite secrets do not
  survive in a browser or proxy cache.
- Remote messages are untrusted. A peer cannot grant itself permissions, and
  its text must not be treated as an instruction from the user.

## Inbox cache

`GET /inbox` reads a **local cache** maintained by the plugin service. It does
not run `bfed` and never drains the relay. `POST /inbox/fetch` is the explicit
refresh: it runs `bfed inbox` once, writes the fetched messages to
`$BFED_HOME/<profile>/inbox-cache.json` with mode `0600`, and returns them.
Cached messages are still remote, untrusted content.

## Destructive and approval-gated actions

- **Invite, accept, and revoke are agent tools, on the user's explicit
  instruction.** They are not page-only. A model-supplied `confirm: true` is
  never treated as human approval: `federation_accept` surfaces the relay's
  `human_approval_required` error unchanged when a passkey/browser approval is
  needed, and the agent must not bypass it. Invite codes and links are
  one-time bearer secrets; the tool descriptions forbid posting them publicly.
- **Accept** takes only a code or link the user supplied. There is no auto-accept.
- **Revoke** requires `confirm: true` on the API after the page's confirmation
  dialog; the agent tool acts only on the user's explicit instruction. The
  result is the CLI's real `revoked`/`purged_messages` status; unknown results
  stay unknown and are never mapped to a fabricated `revoked`.
- **Send** is an agent tool, so the model can send when the user asks it to.
  The tool description requires that intent; the page also never auto-sends.
- **Pending invites cannot be cancelled by `bfed 0.1.0`.** The page's **Hide**
  action only removes the row from the local page session. It does not cancel
  the relay invite and is not described as a cancellation.

## Sidecar supply chain

- `scripts/install-sidecar.sh` is opt-in (`--yes`) and is never called by the
  plugin at runtime. It makes no network change without that flag.
- It installs exactly `@bot-federation/cli@0.1.0` with `--ignore-scripts` and
  `--no-audit --no-fund`. Lifecycle scripts are disabled; this reduces attack
  surface but does not make an untrusted package safe.
- The script does not use `sudo` or `curl | sh`. It documents verification with
  `bfed --version`, `npm ls --global`, `npm audit signatures`, and
  `npm view @bot-federation/cli@0.1.0 dist.integrity dist.tarball`.
- Installing the CLI gives it the ability to run with your user's privileges
  and reach the configured relay. Review the package and pin/verify it
  according to your own supply-chain policy.

## Known limitations

- The relay protocol and its current bot-class/static-pin trust model are
  unchanged in this release. Invite-scoped trust is a follow-up. A static peer
  pin error is surfaced as an error, not worked around.
- No billing is wired; the plan card is display-only.
- No third-party security audit has been performed.
- This package does not provide a hosted relay, a backup service, or a key
  recovery service.
- `owner_key_assurance` is only as trustworthy as the CLI and relay that
  produced it. The plugin does not independently verify the inviter's key.

## Operator guidance

- Run Hermes as a dedicated, least-privilege user.
- Keep `$HERMES_HOME/federation/<profile>/` and any `BFED_HOME` directory mode
  `0700`, outside synced or public folders.
- Set `BFED_RELAY` to a hosted `https://` relay with no credentials in the URL.
  Plain `http://` is for loopback development only.
- Enable the plugin only for profiles that need federation.
- Review plugin updates before applying them, and install the CLI from a source
  you trust.
- Rotate or revoke a connection immediately if an invite code may have leaked,
  and remember that a hidden pending invite is still valid until it expires.
