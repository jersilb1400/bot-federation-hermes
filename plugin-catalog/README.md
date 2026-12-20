# Plugin catalog readiness

**Status: not submitted.** This directory intentionally contains no catalog
entry yet. A catalog entry must point at a real public repository pinned to a
real commit; this package has no public repository, so any entry written today
would be fabricated.

## What a real entry requires

The Hermes catalog validator requires a YAML mapping with at least:

| Key | Requirement |
|---|---|
| `name` | `bot-federation` (lowercase letters, digits, `_`/`-`, 1–64 chars) |
| `repo` | A real public `https://` repository URL |
| `sha` | Exactly **40 lowercase hex characters** — the full commit SHA, not a branch, tag, or short SHA |
| `description` | Non-empty disclosure of what the plugin does and what it contacts |
| `maintainer` | Non-empty maintainer identity |

Useful optional keys: `subdir` (plain relative path if the plugin is not at the
repository root), `title`, `version`, `requires_hermes`, `docs_url`, `tier`,
`category`, `platforms`, and `capabilities` (`provides_tools`,
`provides_hooks`, `provides_middleware`, `requires_env`).

For this plugin the truthful values would be:

- `name: bot-federation`
- `version: "0.3.0"`
- `requires_hermes: ">=0.23.0"`
- `tier: community` (there is no official/verified status)
- `category: desktop`
- `capabilities.provides_tools`: `federation_connections`, `federation_send`,
  `federation_inbox`, `federation_invite`, `federation_accept`, `federation_revoke`
- `capabilities.provides_hooks`: empty
- `capabilities.provides_middleware`: empty
- `capabilities.requires_env`: empty (`bfed` is optional at load)

## Checklist before submitting

1. Create a **public** repository for this package and push a clean history.
   Do not commit `BFED_HOME` identities, `node_modules/`, `tests/ui/.harness/`,
   `tests/ui/artifacts/`, provider keys, or invite codes.
2. Tag the release (`v0.1.1`) and record the full commit SHA:
   `git rev-parse HEAD` — it must be 40 lowercase hex characters.
3. Run the gates from the package root:
   `python3 -m py_compile __init__.py tools.py dashboard/*.py`,
   `python3 -m unittest discover -s tests -p 'test_federation_service.py'`,
   `node --check desktop/plugin.js`,
   `node tests/ui/render-harness.mjs`,
   `hermes plugins validate . --json`, and `hermes plugins doctor . --ci`.
4. Push the tag, then confirm the public URL and SHA resolve.
5. Add the catalog entry with the real `repo`, `sha`, and `docs_url` — here
   as `plugin-catalog/bot-federation.yaml` or wherever your release process
   collects catalog submissions — then run the catalog validator from the
   Hermes plugin-catalog repository:
   `python3 scripts/validate_plugin_catalog.py <entry>.yaml`.

Do not replace `repo` with a placeholder, use a branch name in `sha`, shorten
the SHA, or point at a private repository. Those entries fail admission and
mislead users.
