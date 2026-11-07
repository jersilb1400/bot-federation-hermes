/**
 * Build the real-plugin browser harness with esbuild.
 *
 * The bundle contains the actual desktop/plugin.js plus real react and
 * react-dom. Only `@hermes/plugin-sdk` is aliased to the harness implementation
 * of the SDK surface.
 *
 * Usage: node build-harness.mjs
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(HERE, 'artifacts', 'real-harness')

const INDEX = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Bot Federation — real plugin harness</title>
  <style>
    :root {
      --ui-text-primary: #111827;
      --ui-text-secondary: #4b5563;
      --ui-text-tertiary: #6b7280;
      --ui-stroke-secondary: #d1d5db;
      --ui-accent: #047857;
      --ui-surface-primary: #ffffff;
      --ui-bg: #f3f4f6;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; min-height: 100%; }
    body {
      background: var(--ui-bg);
      color: var(--ui-text-primary);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    #app { min-height: 100vh; display: flex; flex-direction: column; }
    #statusbar {
      height: 24px;
      width: 100%;
      flex: 0 0 auto;
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      padding: 0 8px;
      background: var(--ui-surface-primary);
      border-bottom: 1px solid var(--ui-stroke-secondary);
      overflow: hidden;
    }
    #statusbar-label {
      font-size: 11px;
      color: var(--ui-text-tertiary);
      white-space: nowrap;
    }
    #chip { display: flex; align-items: center; min-width: 0; height: 24px; max-width: calc(100% - 90px); }
    #page { flex: 1 1 auto; width: 100%; min-width: 0; }
    button:focus-visible, input:focus-visible, textarea:focus-visible, a:focus-visible {
      outline: 2px solid var(--ui-accent);
      outline-offset: 2px;
    }
  </style>
</head>
<body>
  <div id="app">
    <div id="statusbar" role="status" aria-label="Hermes status bar">
      <span id="statusbar-label">status</span>
      <div id="chip"></div>
    </div>
    <main id="page"></main>
  </div>
  <script src="./app.js"></script>
</body>
</html>
`

export async function buildHarness({ quiet = false } = {}) {
  fs.mkdirSync(OUT, { recursive: true })
  await build({
    entryPoints: [path.join(HERE, 'harness', 'browser-entry.js')],
    outfile: path.join(OUT, 'app.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome120'],
    jsx: 'automatic',
    loader: { '.js': 'jsx' },
    nodePaths: [path.join(HERE, 'node_modules')],
    alias: {
      '@hermes/plugin-sdk': path.join(HERE, 'harness', 'sdk-stub.js')
    },
    define: { 'process.env.NODE_ENV': '"production"' },
    logLevel: quiet ? 'silent' : 'info',
    sourcemap: true
  })
  fs.writeFileSync(path.join(OUT, 'index.html'), INDEX)
  return OUT
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  buildHarness().then(out => {
    console.log(`harness built: ${out}`)
  }).catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}
