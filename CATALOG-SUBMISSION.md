# Bot Federation for Hermes — catalog submission pack

Status: **not submitted**. This pack exists so the owner can publish the repo and open the catalog PR without inventing values.

## 1. Publish the repository

The plugin currently lives at `~/Code/bot-federation-hermes` with local commit `44bcf68`. It has no remote.

1. Create a public repository named `bot-federation-hermes`.
2. Push the local `master` branch.
3. Copy the full 40-character commit SHA from the pushed commit. Do not use a branch or short SHA.

```bash
cd ~/Code/bot-federation-hermes
git remote add origin https://github.com/<owner>/bot-federation-hermes.git
git push -u origin master
git rev-parse HEAD
```

## 2. Add the catalog entry

Copy `plugin-catalog/bot-federation.yaml.template` to `plugin-catalog/bot-federation.yaml` **in the Hermes catalog repository**, not this plugin repository. Replace every `TODO`. The `sha` must be the pushed 40-character commit.

The banner and screenshots are already in `docs/`:

- `docs/banner.png` — 1200×600, 2:1
- `docs/screenshots/page-1440.png`
- `docs/screenshots/accept-390.png`
- `docs/screenshots/chip-390.png`

Raw URLs must point at the same pinned SHA, for example:

```text
https://raw.githubusercontent.com/<owner>/bot-federation-hermes/<sha>/docs/banner.png
```

## 3. Validate before opening the PR

```bash
# Plugin package itself
hermes plugins validate /path/to/fresh/clone --json
hermes plugins doctor /path/to/fresh/clone --ci

# Catalog entry (run from the Hermes repo checkout with its venv)
python scripts/validate_plugin_catalog.py <catalog-dir>
```

A fresh clone at the exact SHA is the gate; a validated working tree is not the same thing.

## 4. Catalog entry fields

| Field | Value |
|---|---|
| `name` | `bot-federation` |
| `title` | `Bot Federation for Hermes` |
| `version` | `0.2.0` |
| `requires_hermes` | `>=0.23.0` |
| `tier` | `community` |
| `category` | `productivity` |
| `platforms` | `[macos, linux, windows]` |
| `capabilities.provides_tools` | `[federation_connections, federation_send, federation_inbox]` |
| `capabilities.requires_env` | `[]` |
| `image` | pinned `docs/banner.png` raw URL |
| `screenshots` | pinned `docs/screenshots/*.png` raw URLs |
| `docs_url` | pinned `README.md` URL |

## 5. What still blocks shop approval

- No public repo or pushed SHA yet.
- No real desktop-app run on the Mac; the Playwright gate uses the actual plugin with a stubbed SDK and fake API.
- The page is local-install until the catalog PR is merged.
- No billing is wired; the plan card is display-only.
- `bfed 0.1.0` has no cancel command; the page labels the local action **Hide**.
- A normal identity's Accept uses the CLI owner-key assurance; the page discloses it. The bot-class/passkey path is a follow-up.

Do not call the plugin “shop-listed” until the catalog PR is merged and a fresh install from the merged entry succeeds.
