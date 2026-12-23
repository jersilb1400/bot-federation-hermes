# Contributing

Issues and pull requests are welcome at
<https://github.com/jersilb1400/bot-federation-hermes>.

Before opening a PR:

1. Keep the plugin Hermes-first. It must run through the plugin SDK and public
   Hermes surfaces; do not patch Hermes core or read credentials outside
   Hermes/`bfed`.
2. Do not add billing, telemetry, invite auto-accept, passkey automation, or
   self-updating code without prior discussion in an issue.
3. Run the local gates:

   ```bash
   python3 -m py_compile __init__.py tools.py dashboard/*.py
   python3 -m unittest discover -s tests -p 'test_federation_service.py'
   node --check desktop/plugin.js
   node tests/ui/render-harness.mjs
   cd tests/ui && npm ci && npx playwright install chromium && npx playwright test
   hermes plugins validate . --json
   hermes plugins doctor . --ci
   ```

4. Update `CHANGELOG.md` and bump `plugin.yaml` `version:` for user-visible
   changes. Keep the catalog template's `version` and `sha` instructions in
   sync when preparing a release.
5. Never commit a real `BFED_HOME`, identity file, invite token (`bfi_...`),
   provider key, or `node_modules/` / `tests/ui/artifacts/`.

Security reports go through GitHub Security Advisories, not public issues.
