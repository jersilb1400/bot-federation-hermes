# UI tests — Bot Federation desktop half

`desktop/plugin.js` is the gate. These tests do **not** require the Hermes
desktop app to be running, but they do run the real plugin in Chromium: the
Playwright gate bundles the actual `desktop/plugin.js` with esbuild, mounts the
real route page and status-bar chip with real React, and drives them like a
user. Only `@hermes/plugin-sdk` is replaced (React implementations of the hooks
plus a recorded fake `ctx.rest`). There is no static mockup in this package; this
harness and the Playwright gate are the UI evidence.

## 1. Real-plugin Playwright gate (required)

```bash
cd tests/ui
node --check ../../desktop/plugin.js
npm install                       # once
npx playwright install chromium   # once
npx playwright test
```

`playwright.config.mjs` runs `real-plugin.spec.mjs` and builds the bundle first
(`globalSetup` → `build-harness.mjs`). The bundle contains the real plugin,
real React and real ReactDOM; `harness/sdk-stub.js` supplies the SDK surface and
`harness/fake-api.js` records every call. 42 checks run at 1440×900 and 390×844:

- page/chip mount, required headings and controls, real type labels;
- document and element horizontal overflow = 0;
- chip is exactly status-bar height with `min-height:0` and ellipsis truncation;
- invite → create → session code/link copy, then the pending row can copy it;
- accept → `/invites/preview` → explicit Accept with
  `{confirm:true, grants:["chat.send","chat.receive"], accepts:[…]}`;
- elevated scopes warn and the Accept button refuses; preview errors are readable;
- `human_approval_required` and non-`active` statuses never claim success;
- revoke confirmation (Cancel sends nothing), real `revoked` only, read-only
  revoked chat, `unknown` status never called success;
- empty, error, `bfed_missing`, `identity_missing`, loading, revoked states;
- `/status` tokens never reach the DOM or clipboard;
- inbox cache is fetched once and never polled; Refresh is the only
  `/inbox/fetch`;
- send success/failure with no fake success;
- `aria-modal` + focus trap + inert page/chip, Escape, and focus restore;
- Add-me/account copy, disabled “Upgrade — coming soon”, no dead `a[href]`.

Screenshots are written to `tests/ui/artifacts/real/`. The bundle is generated
under `tests/ui/artifacts/real-harness/` (ignored).

## 2. Render harness (fast structural check)

```bash
cd tests/ui
node render-harness.mjs
```

`render-harness.mjs` builds a scratch module tree under `tests/ui/.harness/`
with *stub* React/SDK modules, copies the current `desktop/plugin.js` into it,
calls `plugin.register(ctx)`, and recursively renders every surface with
fixture data. It asserts registration, headings, all states, chip text, and the
static contract: allowed imports only, no shell/`bfed`/`fetch`, theme variables
only (no hex/rgb/hsl), polls ≥15 s, no inbox polling, and documented REST paths.

This harness cannot prove CSS, focus, or real event handling. The Playwright
gate above is the one that proves those.

## 3. Static mockup removed

The old optional mockup comparison was removed from this repository because it
depended on a private design-reference file that is not part of the package.
`real-plugin.spec.mjs` is the UI evidence.

## Notes

- The render harness's `useQuery` stub is keyed by the second element of
  `queryKey` (`status`, `peers`, `inbox`). Pending invites arrive inside
  `/status` (`pending`); the plugin API has no `GET /invites`.
- `/status` returns pending invites **without** the bearer `token`/`link`
  (`has_code` says one exists). The page keeps codes minted during this page
  session in React state; an older entry shows an explicit “created in an
  earlier session” line instead of pretending it can copy a secret it does not
  have. The Playwright gate seeds a token into `/status` and proves the page
  still refuses to render or copy it.
- `Page` accepts optional initial-state props (`initialInvite`, `initialAccept`,
  `initialAcceptPreview`, `initialAcceptCode`, `initialSelected`,
  `initialRevoke`) so the render harness can render dialogs and the selected
  chat. Production registration always renders `<Page />` with defaults.
