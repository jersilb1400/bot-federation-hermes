# Bot Federation for Hermes — catalog submission pack

Status: **repository published; catalog PR not submitted yet.** The plugin is
installable from GitHub, but it must not be called catalog-listed until the
Hermes catalog PR is merged.

## 1. Repository and release

- Public repository: <https://github.com/jersilb1400/bot-federation-hermes>
- Release tag: `v0.3.0`
- Catalog pin: the full 40-character commit SHA of that tag

The release tree contains no build briefs, private design references,
identities, provider keys, or absolute developer paths.

## 2. Add the catalog entry

Copy `plugin-catalog/bot-federation.yaml.template` to `plugin-catalog/bot-federation.yaml`
in the **Hermes catalog repository** (not this plugin repository). Replace every
`TODO` and use the full pushed commit SHA. The banner and screenshots are in
`docs/`:

- `docs/banner.png` — 1200×600, 2:1
- `docs/screenshots/page-1440.png`
- `docs/screenshots/accept-390.png`
- `docs/screenshots/chip-390.png`

Raw URLs must point at the same pinned SHA, for example:

```text
https://raw.githubusercontent.com/jersilb1400/bot-federation-hermes/<sha>/docs/banner.png
```

## 3. Validate before opening the PR

```bash
# Plugin package itself, from a fresh clone at the tag
hermes plugins validate . --json
hermes plugins doctor . --ci

# Catalog entry (run from the Hermes repo checkout with its venv)
python scripts/validate_plugin_catalog.py <catalog-dir>
```

A fresh clone at the exact SHA is the gate; a validated working tree is not the
same thing.

## 4. Entry fields

| Field | Value |
|---|---|
| `name` | `bot-federation` |
| `repo` | `https://github.com/jersilb1400/bot-federation-hermes` |
| `title` | `Bot Federation for Hermes` |
| `version` | `0.3.0` |
| `requires_hermes` | `>=0.23.0` |
| `tier` | `community` |
| `category` | `desktop` |
| `maintainer` | `Jeremy Silbernagel` |
| `platforms` | `[macos, linux, windows]` |
| `capabilities.provides_tools` | `[federation_connections, federation_send, federation_inbox, federation_invite, federation_accept, federation_revoke]` |
| `capabilities.requires_env` | `[]` |
| `image` | pinned `docs/banner.png` raw URL |
| `screenshots` | pinned `docs/screenshots/*.png` raw URLs |
| `docs_url` | pinned `README.md` URL |

## 5. Current limitations to disclose in review

- No billing is wired; the plan card is display-only.
- `bfed 0.1.0` has no cancel command; the page labels the local action **Hide**.
- The Playwright gate uses the actual desktop plugin with a stubbed SDK and fake
  API. The plugin has not been exercised in a full manual desktop-app run as
  part of this release checklist.
- Bot-class status is read-only. Creating a bot-class certificate is still an
  owner `bfed bootstrap` passkey ceremony; the plugin does not automate it.
- A normal identity's accept can return `human_approval_required`; the plugin
  surfaces that state rather than bypassing it.

Do not call the plugin “shop-listed” or “catalog-listed” until the catalog PR is
merged and a fresh install from the merged entry succeeds.
