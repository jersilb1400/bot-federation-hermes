/**
 * Real-plugin Playwright gate for the Bot Federation desktop half.
 *
 * It loads a browser bundle built by esbuild from the ACTUAL
 * `desktop/plugin.js`, mounted with real React, and served over localhost.
 * Only `@hermes/plugin-sdk` is replaced with a React implementation of the SDK
 * surface plus a recorded fake `ctx.rest` API. The page is the real page.
 *
 * Run:
 *   PLAYWRIGHT_BROWSERS_PATH=$HOME/.cache/ms-playwright npx playwright test
 *
 * The older `mockup.spec.mjs` is a static design reference, not this gate.
 */

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(HERE, 'artifacts', 'real-harness')
const SHOTS = path.join(HERE, 'artifacts', 'real')
const TOKEN = `bfi_${'c'.repeat(48)}`
const TOKEN_TWO = `bfi_${'b'.repeat(48)}`

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 }
]

let server
let base

test.beforeAll(async () => {
  fs.mkdirSync(SHOTS, { recursive: true })
  server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://harness.local')
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1)
    const full = path.join(ROOT, file)
    if (!full.startsWith(ROOT)) {
      response.writeHead(403)
      response.end('forbidden')
      return
    }
    try {
      const data = fs.readFileSync(full)
      const type = file.endsWith('.js')
        ? 'text/javascript; charset=utf-8'
        : file.endsWith('.map')
          ? 'application/json'
          : 'text/html; charset=utf-8'
      response.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
      response.end(data)
    } catch {
      response.writeHead(404)
      response.end('not found')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}`
})

test.afterAll(async () => {
  if (server) await new Promise(resolve => server.close(resolve))
})

function watch(page) {
  const errors = []
  page.on('pageerror', error => errors.push(`pageerror: ${error.message}`))
  page.on('console', message => {
    if (message.type() === 'error') errors.push(`console: ${message.text()}`)
  })
  return errors
}

async function open(page, query = 'scenario=connected') {
  await page.goto(`${base}/?${query}`)
  await expect(page.locator('[data-bf-page]')).toBeVisible()
  await expect(page.locator('[data-bf-chip]')).toBeVisible()
  await page.waitForFunction(() => window.__BF_READY__ === true)
}

async function calls(page, predicate = () => true) {
  return page.evaluate(source => {
    const fn = new Function('call', `return (${source})(call)`)
    return window.__BF_CALLS__.filter(call => fn(call))
  }, predicate.toString())
}

async function clipboard(page) {
  return page.evaluate(() => navigator.clipboard.readText())
}

async function grantClipboard(page) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
}

async function overflow(page) {
  return page.evaluate(() => {
    const viewport = document.documentElement.clientWidth
    const bad = [...document.querySelectorAll('body *')]
      .filter(element => {
        const rect = element.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return false
        const style = getComputedStyle(element)
        if (style.position === 'fixed') return false
        if (style.visibility === 'hidden' || style.display === 'none') return false
        return rect.right > viewport + 1 || rect.left < -1
      })
      .map(element => ({
        tag: element.tagName,
        label: (element.getAttribute('aria-label') || element.textContent || '').trim().slice(0, 60),
        right: Math.round(element.getBoundingClientRect().right),
        left: Math.round(element.getBoundingClientRect().left)
      }))
    return {
      viewport,
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      bad: bad.slice(0, 12)
    }
  })
}

async function expectNoOverflow(page) {
  const metrics = await overflow(page)
  expect(metrics.documentWidth, `document scrollWidth; overflowing: ${JSON.stringify(metrics.bad)}`).toBeLessThanOrEqual(metrics.viewport + 1)
  expect(metrics.bodyWidth, `body scrollWidth; overflowing: ${JSON.stringify(metrics.bad)}`).toBeLessThanOrEqual(metrics.viewport + 1)
  expect(metrics.bad, `elements crossing the viewport: ${JSON.stringify(metrics.bad)}`).toEqual([])
}

async function focusInsideDialog(page) {
  return page.evaluate(() => {
    const active = document.activeElement
    const dialog = document.querySelector('[role="dialog"]')
    return Boolean(active && dialog && dialog.contains(active))
  })
}

async function expectFocusInsideDialog(page) {
  await expect.poll(() => focusInsideDialog(page)).toBe(true)
}

for (const viewport of VIEWPORTS) {
  test.describe(`${viewport.name}px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } })

    test('page and chip mount, required controls exist, no horizontal overflow', async ({ page }) => {
      const errors = watch(page)
      await open(page)
      await expect(page.getByRole('heading', { level: 1, name: 'Bot Federation' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Invite a Hermes' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Invite any bot' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Accept an invite' })).toBeVisible()
      await expect(page.getByRole('heading', { level: 3, name: 'Connections' })).toBeVisible()
      await expect(page.getByRole('heading', { level: 3, name: 'Pending invites' })).toBeVisible()
      await expect(page.getByRole('heading', { level: 3, name: 'Bridge chat' })).toBeVisible()
      await expect(page.getByRole('heading', { level: 3, name: 'Security' })).toBeVisible()
      await expect(page.getByRole('heading', { level: 3, name: 'Plan' })).toBeVisible()
      await expect(page.locator('[data-bf-chip]')).toContainText('Bot Federation · 2 connected · 1 pending invite')

      const types = await page.locator('[data-bf-peer-type]').allTextContents()
      expect(types).toContain('Hermes')
      expect(types).toContain('Other AI')
      await expect(page.locator('[data-bf-peer-row]').first()).toContainText("Jim DeLong's Hermes")
      await expect(page.getByText('This identity reports no Add-me link. Send the account ID instead.')).toBeVisible()

      const shortButtons = await page.locator('button:not([data-bf-chip])').evaluateAll(nodes =>
        nodes.filter(node => node.getBoundingClientRect().height > 0 && node.getBoundingClientRect().height < 43)
          .map(node => ({ name: node.getAttribute('aria-label') || node.textContent.trim(), height: node.getBoundingClientRect().height }))
      )
      expect(shortButtons, `buttons under 44px: ${JSON.stringify(shortButtons)}`).toEqual([])

      await expectNoOverflow(page)
      await expect(page.locator('a[href]')).toHaveCount(0)

      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-connected.png`), fullPage: true })
      expect(errors).toEqual([])
    })

    test('chip is 24px-bar height with ellipsis instead of overflow', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=many')
      const bar = page.locator('#statusbar')
      const chip = page.locator('[data-bf-chip]')
      const barBox = await bar.boundingBox()
      const chipBox = await chip.boundingBox()
      expect(chipBox.height).toBeGreaterThan(16)
      expect(Math.abs(chipBox.height - barBox.height)).toBeLessThanOrEqual(1.5)
      expect(chipBox.y).toBeGreaterThanOrEqual(barBox.y - 1.5)
      expect(chipBox.y + chipBox.height).toBeLessThanOrEqual(barBox.y + barBox.height + 1.5)

      const text = await chip.locator('span').last().evaluate(element => ({
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        textOverflow: getComputedStyle(element).textOverflow,
        whiteSpace: getComputedStyle(element).whiteSpace
      }))
      expect(text.textOverflow).toBe('ellipsis')
      expect(text.whiteSpace).toBe('nowrap')
      if (viewport.width < 1000) {
        expect(text.scrollWidth).toBeGreaterThan(text.clientWidth)
      }
      await expectNoOverflow(page)

      await chip.click()
      expect(await page.evaluate(() => window.__BF_NAVIGATED__)).toBe('/bot-federation')

      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-chip.png`), fullPage: false })
      expect(errors).toEqual([])
    })

    test('invite: create, copy the session code, and never claim a send', async ({ page }) => {
      const errors = watch(page)
      await grantClipboard(page)
      await open(page)
      await page.getByRole('button', { name: 'Invite a Hermes' }).click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      await expect(dialog).toHaveAttribute('aria-modal', 'true')
      await expect(page.locator('[data-bf-modal-background="page"]')).toHaveAttribute('inert', '')
      await expect(page.locator('[data-bf-chip]')).toHaveAttribute('inert', '')
      await expectFocusInsideDialog(page)

      await page.getByLabel('Their Add-me link or account ID').fill('https://relay.example/invite?to=acct_client0001')
      await page.getByLabel('Label (optional)').fill('Client Hermes')
      await page.getByRole('button', { name: 'Create invite' }).click()
      await expect(page.getByRole('heading', { level: 2, name: 'Invite created' })).toBeVisible()
      await expectFocusInsideDialog(page)
      await expect(page.getByRole('textbox', { name: 'Invite code', exact: true })).toHaveValue(TOKEN_TWO)
      await expect(page.getByRole('textbox', { name: 'Invite link', exact: true })).toHaveValue(new RegExp(`#invite=${TOKEN_TWO}`))

      await page.getByRole('button', { name: 'Copy code', exact: true }).click()
      await expect.poll(() => clipboard(page)).toBe(TOKEN_TWO)
      await page.getByRole('button', { name: 'Copy link', exact: true }).click()
      await expect.poll(() => clipboard(page)).toBe(`https://bot-federation-relay.jeremy-caf.workers.dev/accept#invite=${TOKEN_TWO}`)

      const created = await calls(page, call => call.method === 'POST' && call.path === '/invites')
      expect(created).toHaveLength(1)
      expect(created[0].body).toEqual({
        target: 'https://relay.example/invite?to=acct_client0001',
        label: 'Client Hermes'
      })
      expect(created[0].body.confirm).toBeUndefined()

      await page.getByRole('button', { name: 'Done' }).click()
      await expect(dialog).toHaveCount(0)
      await expect.poll(() => page.evaluate(() => document.activeElement && document.activeElement.textContent)).toBe('Invite a Hermes')
      await expect(page.locator('[data-bf-invite-row]')).toHaveCount(2)
      await expect(page.locator(`[data-bf-invite-code="inv_0000000000000000000000000002"]`)).toHaveValue(TOKEN_TWO)
      await page.getByRole('button', { name: 'Hide invite for Client Hermes' }).click()
      await expect(page.locator('[data-bf-invite-row]')).toHaveCount(1)
      await expect(page.getByText('Hide removes this row from this page only; it does not cancel the invite at the relay.')).toBeVisible()
      await expectNoOverflow(page)
      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-invite.png`), fullPage: true })
      expect(errors).toEqual([])
    })

    test('invite failure is readable and never shows a fabricated code', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=connected&create=error')
      await page.getByRole('button', { name: 'Invite a Hermes' }).click()
      await page.getByLabel('Their Add-me link or account ID').fill('acct_client0001')
      await page.getByRole('button', { name: 'Create invite' }).click()
      await expect(page.getByText('That target is not valid').first()).toBeVisible()
      await expect(page.getByRole('heading', { level: 2, name: 'Invite created' })).toHaveCount(0)
      await expect(page.locator('[data-bf-invite-row]')).toHaveCount(1)
      expect(await calls(page, call => call.path === '/invites')).toHaveLength(1)
      expect(errors).toEqual([])
    })

    test('accept: preview, chat-only grant, explicit confirm, real active status', async ({ page }) => {
      const errors = watch(page)
      await open(page)
      await page.getByRole('button', { name: 'Accept an invite' }).click()
      await expect(page.getByRole('heading', { level: 2, name: 'Accept an invite' })).toBeVisible()
      await page.getByLabel('Invite code or link').fill(`https://bot-federation-relay.jeremy-caf.workers.dev/accept#invite=${TOKEN}`)
      await page.getByRole('button', { name: 'Continue' }).click()

      await expect(page.getByRole('heading', { level: 2, name: 'Review this invite' })).toBeVisible()
      await expectFocusInsideDialog(page)
      await expect(page.locator('[data-bf-preview]')).toContainText("Jim DeLong's Hermes")
      await expect(page.locator('[data-bf-preview]')).toContainText('acct_waa2wvnome42')
      await expect(page.locator('[data-bf-preview]')).toContainText('Owner-key assurance')
      await expect(page.locator('[data-bf-preview]')).toContainText('normal identity · owner key present')
      await expect(page.locator('[data-bf-scope-ok]')).toContainText('chat.send and chat.receive')
      await expect(page.locator('[data-bf-scope-warning]')).toHaveCount(0)

      const previews = await calls(page, call => call.path === '/invites/preview')
      expect(previews).toHaveLength(1)
      expect(previews[0].body).toEqual({ code: TOKEN })
      const before = await calls(page, call => call.path === '/invites/accept')
      expect(before).toHaveLength(0)

      await page.getByRole('button', { name: 'Accept', exact: true }).click()
      await expect(page.getByRole('heading', { level: 2, name: 'Bridge active' })).toBeVisible()
      await expectFocusInsideDialog(page)
      await expect(page.getByRole('dialog')).toContainText('new1-safety-2222-3333-4444-5555-6666-7777')

      const accept = await calls(page, call => call.path === '/invites/accept')
      expect(accept).toHaveLength(1)
      expect(accept[0].body).toEqual({
        code: TOKEN,
        confirm: true,
        grants: ['chat.send', 'chat.receive'],
        accepts: ['chat.send', 'chat.receive']
      })

      await page.getByRole('button', { name: 'Done' }).click()
      await expect.poll(() => page.evaluate(() => document.activeElement && document.activeElement.textContent)).toBe('Accept an invite')
      await expect(page.locator('[data-bf-invite-row]')).toHaveCount(0)
      await expectNoOverflow(page)
      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-accept.png`), fullPage: true })
      expect(errors).toEqual([])
    })

    test('accept: elevated scopes warn and refuse automatic accept', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=connected&preview=elevated')
      await page.getByRole('button', { name: 'Accept an invite' }).click()
      await page.getByLabel('Invite code or link').fill(TOKEN)
      await page.getByRole('button', { name: 'Continue' }).click()
      await expect(page.locator('[data-bf-scope-warning]')).toBeVisible()
      await expect(page.locator('[data-bf-scope-warning]')).toContainText('admin.write')
      await expect(page.getByRole('button', { name: 'Accept', exact: true })).toBeDisabled()
      const accepts = await calls(page, call => call.path === '/invites/accept')
      expect(accepts).toHaveLength(0)
      await expectNoOverflow(page)
      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-scope-warning.png`), fullPage: true })
      expect(errors).toEqual([])
    })

    test('accept: an incomplete preview is refused, never partially accepted', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=connected&preview=incomplete')
      await page.getByRole('button', { name: 'Accept an invite' }).click()
      await page.getByLabel('Invite code or link').fill(TOKEN)
      await page.getByRole('button', { name: 'Continue' }).click()
      await expect(page.getByRole('alert')).toContainText('did not return a complete invite preview')
      await expect(page.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(0)
      expect(await calls(page, call => call.path === '/invites/accept')).toHaveLength(0)
      expect(errors).toEqual([])
    })

    test('accept: preview failure is readable and does not open a confirm path', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=connected&preview=error')
      await page.getByRole('button', { name: 'Accept an invite' }).click()
      await page.getByLabel('Invite code or link').fill(TOKEN)
      await page.getByRole('button', { name: 'Continue' }).click()
      await expect(page.getByRole('alert')).toContainText('That invite code is not valid')
      await expect(page.getByRole('button', { name: 'Accept', exact: true })).toHaveCount(0)
      expect(await calls(page, call => call.path === '/invites/accept')).toHaveLength(0)
      expect(errors).toEqual([])
    })

    test('accept: human approval required never fakes success', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=connected&accept=approval')
      await page.getByRole('button', { name: 'Accept an invite' }).click()
      await page.getByLabel('Invite code or link').fill(TOKEN)
      await page.getByRole('button', { name: 'Continue' }).click()
      await page.getByRole('button', { name: 'Accept', exact: true }).click()
      await expect(page.locator('[data-bf-approval]')).toBeVisible()
      await expect(page.getByRole('heading', { level: 2, name: 'Bridge active' })).toHaveCount(0)
      await expect(page.getByRole('heading', { level: 2, name: 'Invite accepted' })).toHaveCount(0)
      await expect(page.getByRole('dialog')).toContainText('Nothing was accepted here.')
      const accept = await calls(page, call => call.path === '/invites/accept')
      expect(accept).toHaveLength(1)
      expect(accept[0].body.confirm).toBe(true)
      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-approval.png`), fullPage: true })
      expect(errors).toEqual([])
    })

    test('accept: a non-active status is reported verbatim, not as active', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=connected&accept=nonactive')
      await page.getByRole('button', { name: 'Accept an invite' }).click()
      await page.getByLabel('Invite code or link').fill(TOKEN)
      await page.getByRole('button', { name: 'Continue' }).click()
      await page.getByRole('button', { name: 'Accept', exact: true }).click()
      await expect(page.getByRole('heading', { level: 2, name: 'Invite accepted' })).toBeVisible()
      await expect(page.getByRole('heading', { level: 2, name: 'Bridge active' })).toHaveCount(0)
      await expect(page.getByRole('dialog')).toContainText('status “unknown”')
      await expect(page.getByRole('button', { name: 'Open Bridge chat' })).toHaveCount(0)
      expect(errors).toEqual([])
    })

    test('revoke: confirm, cancel sends nothing, focus returns, chat becomes read-only', async ({ page }) => {
      const errors = watch(page)
      await open(page)
      await page.getByRole('button', { name: "Open chat with Jim DeLong's Hermes" }).click()
      await expect(page.getByRole('log', { name: "Messages with Jim DeLong's Hermes" })).toContainText('Direct Bridge is live.')
      await page.getByRole('button', { name: "Revoke Bridge with Jim DeLong's Hermes" }).click()
      await expect(page.getByRole('heading', { level: 2, name: 'Revoke this Bridge?' })).toBeVisible()
      await expectFocusInsideDialog(page)
      await page.getByRole('button', { name: 'Cancel' }).click()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      expect(await calls(page, call => call.path.includes('/revoke'))).toHaveLength(0)
      await expect.poll(() => page.evaluate(() => document.activeElement && document.activeElement.getAttribute('aria-label')))
        .toBe("Revoke Bridge with Jim DeLong's Hermes")

      await page.getByRole('button', { name: "Revoke Bridge with Jim DeLong's Hermes" }).click()
      await page.getByRole('button', { name: 'Revoke Bridge' }).click()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      const revoke = await calls(page, call => call.path.includes('/revoke'))
      expect(revoke).toHaveLength(1)
      expect(revoke[0].body).toEqual({ confirm: true })
      await expect(page.locator(`[data-bf-peer-row="${'fed_v2yhagox36vzvbpg6pclv4d3ky'}"]`)).toHaveAttribute('data-bf-peer-status', 'revoked')
      await expect(page.locator('[data-bf-chip]')).toContainText('1 connected · 1 revoked')
      await expect(page.getByLabel("Message Jim DeLong's Hermes (read-only)")).toBeDisabled()
      await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
      await expect(page.getByRole('log', { name: "Messages with Jim DeLong's Hermes" })).toContainText('Direct Bridge is live.')
      await expectNoOverflow(page)
      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-revoked.png`), fullPage: true })
      expect(errors).toEqual([])
    })

    test('revoke: an unconfirmed relay status is not called success', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=connected&revoke=unknown')
      await page.getByRole('button', { name: "Open chat with Jim DeLong's Hermes" }).click()
      await page.getByRole('button', { name: "Revoke Bridge with Jim DeLong's Hermes" }).click()
      await page.getByRole('button', { name: 'Revoke Bridge' }).click()
      await expect(page.locator('[data-bf-revoke-result="unknown"]')).toBeVisible()
      await expect(page.getByRole('heading', { level: 2, name: 'Revoke this Bridge?' })).toBeVisible()
      await expect(page.locator('[data-bf-peer-row="fed_v2yhagox36vzvbpg6pclv4d3ky"]')).toHaveAttribute('data-bf-peer-status', 'active')
      const notes = await page.evaluate(() => window.__BF_NOTES__ || [])
      expect(notes.some(note => String(note.message).includes('revoked'))).toBe(false)
      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-revoke-unknown.png`), fullPage: true })
      expect(errors).toEqual([])
    })

    test('inbox cache loads once, refresh is the only fetch', async ({ page }) => {
      const errors = watch(page)
      await open(page)
      await page.getByRole('button', { name: "Open chat with Jim DeLong's Hermes" }).click()
      await page.waitForTimeout(1600)
      const before = await calls(page, call => call.path.startsWith('/inbox'))
      expect(before.filter(call => call.method === 'GET')).toHaveLength(1)
      expect(before.filter(call => call.path === '/inbox/fetch')).toHaveLength(0)

      await page.getByRole('button', { name: 'Refresh messages from the relay' }).click()
      await expect(page.locator('[data-bf-inbox-status]')).toContainText('Inbox refreshed from the relay.')
      await expect(page.getByRole('log')).toContainText('A message fetched by the explicit refresh.')
      const after = await calls(page, call => call.path.startsWith('/inbox'))
      expect(after.filter(call => call.path === '/inbox/fetch')).toHaveLength(1)
      expect(after.filter(call => call.method === 'GET').length).toBeGreaterThanOrEqual(2)
      expect(errors).toEqual([])
    })

    test('send posts the message and clears the draft, without fake success', async ({ page }) => {
      const errors = watch(page)
      await open(page)
      await page.getByRole('button', { name: "Open chat with Jim DeLong's Hermes" }).click()
      expect(await calls(page, call => call.path.includes('/messages'))).toHaveLength(0)
      await page.getByLabel("Message Jim DeLong's Hermes").fill('A test message from the page.')
      await page.getByRole('button', { name: 'Send' }).click()
      await expect(page.getByLabel("Message Jim DeLong's Hermes")).toHaveValue('')
      await expect(page.getByText('The bfed sidecar reported an error')).toHaveCount(0)
      const sends = await calls(page, call => call.path.includes('/messages'))
      expect(sends).toHaveLength(1)
      expect(sends[0].body).toEqual({ text: 'A test message from the page.' })
      // The real service does not add sent messages to the inbox cache; the
      // page correctly waits for an explicit refresh instead of inventing one.
      await expect(page.getByRole('log')).not.toContainText('A test message from the page.')
      expect(errors).toEqual([])
    })

    test('send failure stays visible and does not clear the draft', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=connected&send=error')
      await page.getByRole('button', { name: "Open chat with Jim DeLong's Hermes" }).click()
      await page.getByLabel("Message Jim DeLong's Hermes").fill('This should not be lost.')
      await page.getByRole('button', { name: 'Send' }).click()
      await expect(page.getByText('The bfed sidecar reported an error')).toBeVisible()
      await expect(page.getByLabel("Message Jim DeLong's Hermes")).toHaveValue('This should not be lost.')
      await expect(page.getByRole('log')).not.toContainText('This should not be lost.')
      expect(errors).toEqual([])
    })

    test('states: empty, bfed missing, identity missing, error, and loading are readable', async ({ page }) => {
      const errors = watch(page)

      await open(page, 'scenario=empty')
      await expect(page.getByText('No connections yet')).toBeVisible()
      await expect(page.getByText('No pending invites')).toBeVisible()
      await expect(page.locator('[data-bf-chip]')).toContainText('0 connected · no Bridges')
      await expectNoOverflow(page)
      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-empty.png`), fullPage: true })

      await open(page, 'scenario=bfed-missing')
      await expect(page.locator('[data-bf-state="bfed-missing"]')).toContainText('The bfed sidecar is not installed')
      await expect(page.locator('[data-bf-state="bfed-missing"]')).toContainText('npm install --global @bot-federation/cli')
      await expect(page.locator('[data-bf-chip]')).toContainText('sidecar missing')
      await expectNoOverflow(page)
      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-bfed-missing.png`), fullPage: true })

      await open(page, 'scenario=identity-missing')
      await expect(page.locator('[data-bf-state="identity-missing"]')).toContainText('Set up your federation identity')
      await expect(page.locator('[data-bf-chip]')).toContainText('set up identity')
      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-identity-missing.png`), fullPage: true })

      await open(page, 'scenario=error')
      await expect(page.locator('[data-bf-state="error"]')).toBeVisible()
      await expect(page.locator('[data-bf-state="error"]')).toContainText('The relay refused the read.')
      await expect(page.locator('[data-bf-chip]')).toContainText('unavailable')
      await page.screenshot({ path: path.join(SHOTS, `${viewport.name}-error.png`), fullPage: true })

      await open(page, 'scenario=loading')
      await expect(page.locator('[data-bf-state="loading"]')).toBeVisible()
      await expect(page.getByRole('heading', { level: 3, name: 'Connections' })).toBeVisible({ timeout: 5000 })
      await expect(page.locator('[data-bf-state="loading"]')).toHaveCount(0)
      expect(errors).toEqual([])
    })

    test('states: a pending Bridge is readable and cannot chat yet', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=pending')
      await expect(page.locator('[data-bf-peer-row]')).toHaveCount(1)
      await expect(page.locator('[data-bf-peer-row]')).toHaveAttribute('data-bf-peer-status', 'pending')
      await expect(page.locator('[data-bf-peer-row]')).toContainText('Client staging bot')
      await expect(page.getByRole('button', { name: 'Open chat with Client staging bot' })).toBeDisabled()
      await expect(page.locator('[data-bf-chip]')).toContainText('0 connected · 1 pending')
      await expectNoOverflow(page)
      expect(errors).toEqual([])
    })

    test('states: revoked Bridge starts read-only', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=revoked')
      await page.getByRole('button', { name: 'Open read-only chat with Old laptop bot' }).click()
      await expect(page.getByRole('log', { name: 'Messages with Old laptop bot' })).toContainText('This message arrived before the revoke.')
      await expect(page.getByLabel('Message Old laptop bot (read-only)')).toBeDisabled()
      await expect(page.getByRole('button', { name: 'Send' })).toBeDisabled()
      const sends = await calls(page, call => call.path.includes('/messages'))
      expect(sends).toHaveLength(0)
      expect(errors).toEqual([])
    })

    test('status tokens never reach the DOM and cannot be copied', async ({ page }) => {
      const errors = watch(page)
      await open(page, 'scenario=leak')
      const html = await page.content()
      expect(html).not.toContain(TOKEN)
      await expect(page.getByRole('button', { name: 'Copy invite code for Client staging bot' })).toBeDisabled()
      await expect(page.getByText('This code was created in an earlier session')).toBeVisible()
      expect(errors).toEqual([])
    })

    test('Add-me/account copy, real type labels, and disabled Upgrade', async ({ page }) => {
      const errors = watch(page)
      await grantClipboard(page)
      await open(page, 'scenario=addme')
      await page.getByRole('button', { name: 'Copy your account ID' }).click()
      await expect.poll(() => clipboard(page)).toBe('acct_self0001')
      await page.getByRole('button', { name: 'Copy your Add-me link' }).click()
      await expect.poll(() => clipboard(page)).toBe('https://bot-federation-relay.jeremy-caf.workers.dev/invite?to=acct_self0001')
      const upgrade = page.getByRole('button', { name: /Upgrade — coming soon/ })
      await expect(upgrade).toBeDisabled()
      await expect(page.getByText('Display only: this button cannot charge you or change your plan.')).toBeVisible()
      expect(errors).toEqual([])
    })

    test('modal focus trap, inert background, keyboard open/close, and focus restore', async ({ page }) => {
      const errors = watch(page)
      await open(page)
      const inviteButton = page.getByRole('button', { name: 'Invite a Hermes' })
      await inviteButton.focus()
      await page.keyboard.press('Enter')
      await expect(page.getByRole('dialog')).toBeVisible()
      await expectFocusInsideDialog(page)
      await expect(page.locator('[data-bf-modal-background="page"]')).toHaveAttribute('inert', '')
      await expect(page.locator('[data-bf-modal-background="page"]')).toHaveAttribute('aria-hidden', 'true')
      await expect(page.locator('[data-bf-chip]')).toHaveAttribute('inert', '')
      await expectNoOverflow(page)

      for (let index = 0; index < 24; index += 1) {
        await page.keyboard.press('Tab')
        expect(await focusInsideDialog(page), `Tab ${index + 1} escaped the dialog`).toBe(true)
      }
      for (let index = 0; index < 10; index += 1) {
        await page.keyboard.press('Shift+Tab')
        expect(await focusInsideDialog(page), `Shift+Tab ${index + 1} escaped the dialog`).toBe(true)
      }

      await page.keyboard.press('Escape')
      await expect(page.getByRole('dialog')).toHaveCount(0)
      await expect(page.locator('[data-bf-modal-background="page"]')).not.toHaveAttribute('inert', '')
      await expect.poll(() => page.evaluate(() => document.activeElement && document.activeElement.textContent)).toBe('Invite a Hermes')
      expect(errors).toEqual([])
    })
  })
}
