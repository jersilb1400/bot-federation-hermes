# Changelog

All notable changes to Bot Federation for Hermes are recorded here. Versions
follow the repository's `plugin.yaml` `version:` field.

## 0.3.0 — 2026-12-23

- Add read-only **bot-class (bot-auth) status** to the page, `/status` API, and
  `federation_connections` tool. The status is reported only when the identity
  actually holds a bot-class certificate; an unknown answer is never presented
  as verified.
- Keep bot-class certificate creation out of the plugin: `bfed bootstrap`
  remains an owner-run passkey ceremony.
- Align README, SECURITY, and catalog pack with the six agent tools.
- Remove development-only briefs, private reference paths, and the static
  mockup test from the release package.
- Fix the macOS path assertion in the identity test (symlinked `/var`).
- Publish the repository and catalog template; installable with
  `hermes plugins install jersilb1400/bot-federation-hermes --enable`.

## 0.2.0 — 2026-12-18

- Add three explicit-instruction agent tools: `federation_invite`,
  `federation_accept`, and `federation_revoke`.
- Invite tokens and links are returned only in the creating call; list and
  status responses keep tokens redacted. Errors redact `bfi_...` tokens and PEM
  private-key blocks.
- The page remains the human view; accept/revoke keep their confirmation step
  there, while `human_approval_required` from `bfed` is surfaced rather than
  bypassed.
- Add banner and screenshot assets for the plugin catalog.

## 0.1.1 — 2026-11-08

- Initial Hermes plugin: Bot Federation dashboard page, status-bar chip,
  connections/inbox/send tools, and the `bfed` service boundary.

[Unreleased]: https://github.com/jersilb1400/bot-federation-hermes/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/jersilb1400/bot-federation-hermes/releases/tag/v0.3.0
