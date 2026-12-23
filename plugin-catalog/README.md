# Plugin catalog readiness

**Status: repository published; catalog PR not submitted yet.** The plugin is
installable from GitHub, but it is not a Hermes catalog entry until a PR to the
Hermes `plugin-catalog/` directory is reviewed and merged. Do not advertise it
as catalog-listed before that happens.

## Entry values (verified against this release)

| Key | Value |
|---|---|
| `name` | `bot-federation` |
| `repo` | `https://github.com/jersilb1400/bot-federation-hermes` |
| `sha` | the exact 40-character commit SHA of the `v0.3.0` tag |
| `title` | `Bot Federation for Hermes` |
| `version` | `0.3.0` |
| `requires_hermes` | `>=0.23.0` |
| `tier` | `community` |
| `category` | `desktop` |
| `maintainer` | `Jeremy Silbernagel` |
| `platforms` | `[macos, linux, windows]` |
| `capabilities.provides_tools` | `federation_connections`, `federation_send`, `federation_inbox`, `federation_invite`, `federation_accept`, `federation_revoke` |
| `capabilities.provides_hooks` | `[]` |
| `capabilities.provides_middleware` | `[]` |
| `capabilities.requires_env` | `[]` |

`bfed` is optional at load time; the plugin degrades to setup guidance when it
is missing. The `category` must be one of the catalog's allowed values;
`desktop` matches the page and status-chip surfaces this plugin adds.

## Submission checklist

1. ✅ Public repository published with a clean history (internal build briefs
   and absolute development paths removed).
2. ✅ Release tagged `v0.3.0`; the catalog entry pins the full commit SHA.
3. ✅ Gates run on a fresh clone at the tag:
   `python3 -m py_compile __init__.py tools.py dashboard/*.py`,
   `python3 -m unittest discover -s tests -p 'test_federation_service.py'`,
   `node --check desktop/plugin.js`, `node tests/ui/render-harness.mjs`,
   `hermes plugins validate . --json`, `hermes plugins doctor . --ci`.
4. ✅ Playwright gate run from `tests/ui` with Chromium.
5. ⬜ Copy `plugin-catalog/bot-federation.yaml.template` into the Hermes
   `plugin-catalog/` directory as `bot-federation.yaml` with the real SHA, run
   the catalog validator, and open the PR. Only a maintainer merge makes the
   plugin catalog-listed.

Do not replace `repo` with a placeholder, use a branch name in `sha`, shorten
the SHA, or point at a private repository. Those entries fail admission and
mislead users.
