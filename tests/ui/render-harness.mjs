/**
 * Render harness for desktop/plugin.js.
 *
 * The plugin loads uncompiled in Hermes and only imports @hermes/plugin-sdk,
 * react, and react/jsx-runtime. This harness builds a scratch module tree with
 * stubs for those three specifiers, copies the CURRENT plugin file into it,
 * imports the copy, calls plugin.register(ctx), and recursively renders every
 * surface with fixture data.
 *
 * It proves: every state renders without throwing, required headings/controls
 * exist, the chip text is correct, and the source obeys the static contract
 * (allowed imports, no shell/bfed execution, theme vars only, polling >= 15 s).
 *
 * Usage: node tests/ui/render-harness.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const PLUGIN = path.join(REPO, 'desktop', 'plugin.js')
const WORK = path.join(HERE, '.harness')
const MODULES = path.join(WORK, 'node_modules')

const failures = []
let passed = 0

function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`FAIL  ${name}`)
    console.log(`      ${String(error && error.message ? error.message : error).split('\n').join('\n      ')}`)
  }
}

// ---------------------------------------------------------------------------
// Scratch module tree with stubs.
// ---------------------------------------------------------------------------

function write(file, contents) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, contents)
}

function buildStubs() {
  fs.rmSync(WORK, { recursive: true, force: true })
  write(path.join(WORK, 'package.json'), '{"type":"module"}')
  fs.copyFileSync(PLUGIN, path.join(WORK, 'plugin.js'))

  write(
    path.join(MODULES, '@hermes/plugin-sdk/package.json'),
    '{"name":"@hermes/plugin-sdk","type":"module","main":"index.js","exports":{".":"./index.js"}}'
  )
  write(
    path.join(MODULES, '@hermes/plugin-sdk/index.js'),
    `export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar.nav'
export const PALETTE_AREA = 'palette'
export const STATUSBAR_AREAS = { left: 'statusBar.left', right: 'statusBar.right' }

export const host = {
  navigate: route => { globalThis.__BF_NAV__ = route },
  notify: payload => { (globalThis.__BF_NOTES__ ||= []).push(payload) },
  request: async () => { throw new Error('harness: host.request must not be used') },
  state: { activeSessionId: { get: () => null } }
}

export function useQuery(options) {
  const key = Array.isArray(options && options.queryKey) ? options.queryKey[1] : String(options && options.queryKey)
  ;(globalThis.__BF_QUERY_KEYS__ ||= []).push(key)
  const fixture = (globalThis.__BF_QUERIES__ || {})[key] || {}
  if (fixture.loading) {
    return { data: undefined, isLoading: true, isPending: true, isFetching: true, isError: false, error: null, refetch: async () => {} }
  }
  if (fixture.error) {
    return { data: fixture.data, isLoading: false, isPending: false, isFetching: false, isError: true, error: fixture.error, refetch: async () => {} }
  }
  return { data: fixture.data, isLoading: false, isPending: false, isFetching: false, isError: false, error: null, refetch: async () => {} }
}

export function useMutation(options) {
  return {
    mutate: (vars, callbacks) => {
      globalThis.__BF_LAST_MUTATION__ = { vars, mutationFn: options && options.mutationFn }
      if (callbacks && typeof callbacks.onSuccess === 'function') callbacks.onSuccess({ ok: true }, vars)
    },
    mutateAsync: async vars => {
      globalThis.__BF_LAST_MUTATION__ = { vars, mutationFn: options && options.mutationFn }
      return { ok: true }
    },
    isPending: false,
    isError: false,
    isSuccess: false,
    error: null,
    data: undefined,
    reset: () => {}
  }
}

export function useQueryClient() {
  return { invalidateQueries: async () => {}, setQueryData: () => {}, getQueryData: () => undefined }
}
`
  )

  write(
    path.join(MODULES, 'react/package.json'),
    '{"name":"react","type":"module","main":"index.js","exports":{".":"./index.js","./jsx-runtime":"./jsx-runtime.js"}}'
  )
  write(
    path.join(MODULES, 'react/index.js'),
    `export function useState(initial) {
  return [typeof initial === 'function' ? initial() : initial, () => {}]
}
export function useEffect() {}
export function useRef(value) { return { current: value === undefined ? null : value } }
export function useCallback(fn) { return fn }
export function useMemo(fn) { return fn() }
`
  )
  write(
    path.join(MODULES, 'react/jsx-runtime.js'),
    `export function jsx(type, props, key) { return { type, props: props || {}, key } }
export const jsxs = jsx
export const Fragment = Symbol.for('react.fragment')
`
  )
}

// ---------------------------------------------------------------------------
// Tree walker. Function components are invoked; host elements are recorded.
// A render throw names the component and fails the check.
// ---------------------------------------------------------------------------

function collectText(node) {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join(' ')
  if (node && typeof node === 'object' && typeof node.type === 'string') return collectText(node.props && node.props.children)
  return ''
}

function walk(node, out, at = 'root', depth = 0) {
  if (node == null || node === false || node === true) return
  if (typeof node === 'string' || typeof node === 'number') {
    const text = String(node)
    if (text.trim()) out.texts.push(text)
    return
  }
  if (Array.isArray(node)) {
    node.forEach((child, index) => walk(child, out, `${at}[${index}]`, depth))
    return
  }
  if (typeof node !== 'object') return
  if (depth > 400) throw new Error(`render recursion exceeded at ${at}`)

  const type = node.type
  const props = node.props || {}

  if (typeof type === 'function') {
    const name = type.name || '<anonymous>'
    let rendered
    try {
      rendered = type(props)
    } catch (error) {
      const detail = error && error.stack ? error.stack : String(error)
      throw new Error(`render throw in ${name} at ${at}:\n${detail}`)
    }
    out.components.push(name)
    walk(rendered, out, `${at}/${name}`, depth + 1)
    return
  }

  if (typeof type === 'symbol') {
    walk(props.children, out, at, depth + 1)
    return
  }

  if (typeof type === 'string') {
    out.tags.push(type)
    if (type === 'h1' || type === 'h2' || type === 'h3') {
      out.headings.push({ level: type, text: collectText(props.children).replace(/\s+/g, ' ').trim() })
    }
    if (type === 'button') {
      const text = collectText(props.children).replace(/\s+/g, ' ').trim()
      out.buttons.push({
        name: (props['aria-label'] || text || props.title || '').replace(/\s+/g, ' ').trim(),
        text,
        disabled: Boolean(props.disabled),
        title: props.title || ''
      })
    }
    if (type === 'input' || type === 'textarea' || type === 'select') {
      out.inputs.push(props['aria-label'] || props.id || props.name || '')
    }
    if (props['aria-live']) out.live.push(props['aria-live'])
    if (typeof props['data-bf-state'] === 'string') out.states.push(props['data-bf-state'])
    walk(props.children, out, at, depth + 1)
  }
}

function newOut() {
  return { texts: [], tags: [], headings: [], buttons: [], inputs: [], live: [], states: [], components: [] }
}

function textOf(out) {
  return out.texts.join(' ')
}

function has(out, needle, label) {
  const haystack = textOf(out)
  assert.ok(haystack.includes(needle), `${label || 'text'} missing ${JSON.stringify(needle)}\n--- rendered text ---\n${haystack.slice(0, 5000)}`)
}

function heading(out, level, text) {
  assert.ok(
    out.headings.some(item => item.level === level && item.text === text),
    `missing ${level} heading ${JSON.stringify(text)}; found ${JSON.stringify(out.headings)}`
  )
}

function namedButton(out, name) {
  const button = out.buttons.find(item => item.name === name)
  assert.ok(button, `missing button named ${JSON.stringify(name)}; found ${JSON.stringify(out.buttons.map(item => item.name))}`)
  return button
}

// ---------------------------------------------------------------------------
// Fixtures.
// ---------------------------------------------------------------------------

const NOW = Date.now()
const TOKEN = `bfi_${'a'.repeat(32)}`
const SELF = { bot_id: 'bot_self000000000000000000000001', account_id: 'acct_self0001' }

const JIM = {
  federation_id: 'fed_v2yhagox36vzvbpg6pclv4d3ky',
  status: 'active',
  peer: {
    bot_id: 'bot_hhsw4lhgpjzrdxsggckbkg32ai',
    account_id: 'acct_waa2wvnome42',
    org_id: 'org_o2zjrbjch4o4tgux56vx33c3j4'
  },
  label: "Jim DeLong's Hermes",
  may_use: ['chat.send', 'chat.receive'],
  peer_may_use: ['chat.send', 'chat.receive'],
  safety_number: 'cfde-oyda-litl-3mn7-nfgj-kwai-mcx4-apyp',
  has_session: true
}

const HERMES2 = {
  federation_id: 'fed_yoj2dlwui3zopvzw4dnby4hk2a',
  status: 'active',
  peer: {
    bot_id: 'bot_oczhxv3dnmzcgbm5qfuw4q6bum',
    account_id: 'acct_he36qjaxfw2p',
    org_id: 'org_gxag4ll5bo3zwmahvww6orjzt4'
  },
  label: 'Hermes 2',
  may_use: ['chat.send', 'chat.receive'],
  peer_may_use: ['chat.send', 'chat.receive'],
  safety_number: 'j5do-dfol-qrkq-wkjq-yojj-dtc2-jmrx-mcvz',
  has_session: true
}

const PENDING_PEER = {
  federation_id: 'fed_pending0000000000000000000001',
  status: 'pending',
  label: 'Client staging bot',
  peer: { bot_id: 'bot_pending0000000000000000000001', account_id: 'acct_pending01' },
  safety_number: '',
  has_session: false
}

const REVOKED = {
  federation_id: 'fed_revoked0000000000000000000001',
  status: 'revoked',
  label: 'Old laptop bot',
  peer: { bot_id: 'bot_revoked0000000000000000000001', account_id: 'acct_revoked01' },
  safety_number: 'aaaa-bbbb-cccc-dddd-eeee-ffff-gggg-hhhh',
  has_session: false
}

const INVITE = {
  invite_id: 'inv_0000000000000000000000000001',
  token: TOKEN,
  link: `https://bot-federation-relay.jeremy-caf.workers.dev/accept#invite=${TOKEN}`,
  label: 'Client staging bot',
  expires_at: Math.floor(NOW / 1000) + 3600,
  terms: { grant: ['chat.send', 'chat.receive'], request: ['chat.send', 'chat.receive'] }
}

const MESSAGES = [
  {
    mail_id: 'mail_1',
    federation_id: JIM.federation_id,
    kind: 'message',
    text: 'Safety number I see: cfde-oyda-litl-3mn7-nfgj-kwai-mcx4-apyp',
    sender: JIM.peer.bot_id,
    envelope_id: 'env_1',
    received_at: Math.floor((NOW - 120000) / 1000)
  },
  {
    mail_id: 'mail_2',
    federation_id: JIM.federation_id,
    kind: 'message',
    text: 'Direct Bridge is live. Sending the agreement now.',
    sender: SELF.bot_id,
    envelope_id: 'env_2',
    received_at: Math.floor((NOW - 60000) / 1000)
  },
  {
    mail_id: 'mail_3',
    federation_id: JIM.federation_id,
    kind: 'notice',
    text: '',
    notice: { text: 'Delivery receipt' },
    sender: '',
    envelope_id: 'env_3',
    received_at: Math.floor((NOW - 30000) / 1000)
  },
  {
    mail_id: 'mail_4',
    federation_id: JIM.federation_id,
    kind: 'error',
    text: '',
    error: { code: 'quota_exceeded', message: 'Mailbox full.' },
    sender: '',
    envelope_id: 'env_4',
    received_at: Math.floor((NOW - 20000) / 1000)
  }
]

const REVOKED_MESSAGES = [
  {
    mail_id: 'mail_revoked_1',
    federation_id: REVOKED.federation_id,
    kind: 'message',
    text: 'This message arrived before the revoke.',
    sender: REVOKED.peer.bot_id,
    envelope_id: 'env_revoked_1',
    received_at: Math.floor((NOW - 3600000) / 1000)
  }
]

const PREVIEW = {
  inviter_account_id: 'acct_waa2wvnome42',
  inviter_label: "Jim DeLong's Hermes",
  terms: { grant: ['chat.send', 'chat.receive'], request: ['chat.send', 'chat.receive'] },
  expires_at: Math.floor(NOW / 1000) + 600,
  addressed_to: 'acct_self0001',
  owner_key_assurance: 'normal identity · owner key present'
}

const STATUS = {
  identity: { ...SELF, label: "Jeremy's Hermes" },
  peers: [JIM, HERMES2],
  pending: [INVITE],
  setup: {},
  bfed: { available: true, version: '0.1.1' }
}

function fixtures(overrides = {}) {
  return {
    status: { data: STATUS },
    peers: { data: { peers: [JIM, HERMES2] } },
    inbox: { data: { messages: MESSAGES } },
    ...overrides
  }
}

// ---------------------------------------------------------------------------
// Import the copy and capture registrations.
// ---------------------------------------------------------------------------

buildStubs()
const plugin = (await import(`${pathToFileURL(path.join(WORK, 'plugin.js')).href}?v=${Date.now()}`)).default

function register() {
  const registrations = []
  const ctx = {
    register: contribution => registrations.push(contribution),
    rest: async () => {
      throw new Error('harness: the page called ctx.rest during a render')
    }
  }
  plugin.register(ctx)
  return registrations
}

function surface(registrations, area) {
  const found = registrations.find(item => item.area === area)
  assert.ok(found, `missing registration for area ${area}`)
  return found
}

function renderPage(queryFixtures, props = {}) {
  globalThis.__BF_QUERIES__ = queryFixtures
  globalThis.__BF_QUERY_KEYS__ = []
  const registrations = register()
  const page = surface(registrations, 'routes')
  assert.equal(page.data.path, '/bot-federation')
  const element = page.render()
  // The route registers <Page /> with no props. The harness clones the element
  // to exercise the optional initial-state props (dialogs / selected Bridge)
  // without changing production registration.
  const tree = Object.keys(props).length > 0 ? { ...element, props: { ...(element.props || {}), ...props } } : element
  const out = newOut()
  walk(tree, out)
  return { out, registrations, queryKeys: (globalThis.__BF_QUERY_KEYS__ || []).slice() }
}

function renderChip(queryFixtures) {
  globalThis.__BF_QUERIES__ = queryFixtures
  globalThis.__BF_QUERY_KEYS__ = []
  const registrations = register()
  const chip = registrations.find(item => item.area === 'statusBar.right')
  assert.ok(chip, 'missing statusBar.right registration')
  const out = newOut()
  walk(chip.render(), out)
  return out
}

console.log(`\nBot Federation render harness — ${PLUGIN}\n`)

// ---------------------------------------------------------------------------
// Static contract checks.
// ---------------------------------------------------------------------------

const source = fs.readFileSync(PLUGIN, 'utf8')

check('imports only @hermes/plugin-sdk, react, react/jsx-runtime', () => {
  const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(match => match[1])
  assert.ok(specifiers.length >= 3, 'expected the three allowed imports')
  for (const specifier of specifiers) {
    assert.ok(
      specifier === '@hermes/plugin-sdk' || specifier === 'react' || specifier === 'react/jsx-runtime',
      `unexpected import ${specifier}`
    )
  }
  assert.ok(!/\brequire\s*\(/.test(source), 'CommonJS require() found')
})

check('no shell execution and no direct bfed invocation', () => {
  for (const pattern of [/\bshell\.exec\b/, /\bchild_process\b/, /\bexecFile\b/, /\bexecSync\b/, /\bspawn\s*\(/, /\bfetch\s*\(/]) {
    assert.ok(!pattern.test(source), `forbidden pattern ${pattern}`)
  }
  assert.ok(!/['"]bfed['"]\s*,/.test(source), 'bfed used as an argv token')
})

check('theme variables only — no hex/rgb/hsl colour literals', () => {
  for (const pattern of [/#[0-9a-fA-F]{3,8}\b/, /\brgba?\s*\(/, /\bhsla?\s*\(/]) {
    const match = source.match(pattern)
    assert.ok(!match, `colour literal ${match && match[0]}`)
  }
})

check('polling is at least 15000 ms and the inbox is never polled', () => {
  const constants = Object.fromEntries(
    [...source.matchAll(/const\s+([A-Z_]*INTERVAL_MS)\s*=\s*(\d+)/g)].map(match => [match[1], Number(match[2])])
  )
  const intervals = [...source.matchAll(/refetchInterval:\s*([A-Za-z_][A-Za-z0-9_]*|\d+)/g)].map(match => {
    const token = match[1]
    if (/^\d+$/.test(token)) return Number(token)
    assert.ok(token in constants, `unknown interval constant ${token}`)
    return constants[token]
  })
  assert.ok(intervals.length >= 2, `expected the status and peers polls, found ${intervals.length}`)
  for (const interval of intervals) assert.ok(interval >= 15000, `poll too fast: ${interval} ms`)
  for (const [name, value] of Object.entries(constants)) assert.ok(value >= 15000, `${name} is too fast: ${value}`)
  assert.ok(!/INBOX_INTERVAL_MS/.test(source), 'the inbox has no polling interval')
  const inboxQuery = source.match(/queryKey:\s*\[QUERY_ROOT,\s*'inbox'\][\s\S]{0,320}?\n\s*\}\)/)
  assert.ok(inboxQuery, 'inbox query block not found')
  assert.ok(!/refetchInterval/.test(inboxQuery[0]), 'GET /inbox must not be polled; use POST /inbox/fetch')
})

check('chip is height-constrained and truncates with ellipsis', () => {
  assert.ok(/height:\s*'100%'/.test(source), 'chip height:100% missing')
  assert.ok(/minHeight:\s*0/.test(source), 'chip minHeight:0 missing')
  assert.ok(/textOverflow:\s*'ellipsis'/.test(source), 'chip text ellipsis missing')
  assert.ok(/overflow:\s*'hidden'/.test(source), 'chip overflow hidden missing')
})

check('button style sets minHeight 44', () => {
  assert.ok(/minHeight:\s*44/.test(source), 'no 44px button height found')
})

check('only the documented REST paths are used', () => {
  const paths = [...source.matchAll(/rest\(\s*['"`]([^'"`]+)['"`]/g)].map(match => match[1])
  const allowed = [
    '/status',
    '/peers',
    '/invites',
    '/invites/accept',
    '/inbox',
    '/federations/'
  ]
  assert.ok(paths.length >= 4, 'expected REST calls in the page')
  for (const route of paths) {
    assert.ok(allowed.some(prefix => route.startsWith(prefix)), `undocumented REST path ${route}`)
  }
})

// ---------------------------------------------------------------------------
// Registration.
// ---------------------------------------------------------------------------

check('registers route, sidebar row, palette command, and status chip', () => {
  const registrations = register()
  const route = surface(registrations, 'routes')
  assert.equal(route.data.path, '/bot-federation')
  assert.equal(typeof route.render, 'function')

  const nav = surface(registrations, 'sidebar.nav')
  assert.equal(nav.data.path, '/bot-federation')
  assert.equal(nav.data.label, 'Bot Federation')

  const palette = surface(registrations, 'palette')
  assert.equal(palette.data.label, 'Bot Federation: Open')
  assert.equal(typeof palette.data.run, 'function')

  const chip = surface(registrations, 'statusBar.right')
  assert.equal(typeof chip.render, 'function')
})

check('reads only status, peers, and inbox; pending invites come from /status', () => {
  const { queryKeys } = renderPage(fixtures())
  assert.deepEqual(queryKeys, ['status', 'peers', 'inbox'], `queries: ${JSON.stringify(queryKeys)}`)
  assert.ok(!/rest\(\s*['"]\/invites['"]\s*\)/.test(source), 'GET /invites is not in the plugin API')
  assert.ok(
    /rest\(\s*['"]\/invites['"]\s*,\s*\{\s*method:\s*['"]POST['"]/.test(source),
    'POST /invites is the documented create path'
  )
})

// ---------------------------------------------------------------------------
// Connected state.
// ---------------------------------------------------------------------------

check('connected page renders the required headings and data', () => {
  const { out } = renderPage(fixtures())
  heading(out, 'h1', 'Bot Federation')
  heading(out, 'h3', 'Connections')
  heading(out, 'h3', 'Pending invites')
  heading(out, 'h3', 'Security')
  heading(out, 'h3', 'Plan')
  heading(out, 'h3', 'How it works')

  has(out, 'Invite a Hermes')
  has(out, 'Invite any bot')
  has(out, 'Jim DeLong\'s Hermes')
  has(out, 'Hermes 2')
  has(out, 'cfde-oyda-litl-3mn7-nfgj-kwai-mcx4-apyp')
  has(out, 'Last message')
  has(out, 'Active')
  has(out, 'Pending invites')
  has(out, 'Copy code')
  has(out, 'Security')
  has(out, 'Free pilot')
  has(out, 'Upgrade')
  has(out, 'Choose a connection')
  has(out, 'Client staging bot')
  assert.ok(out.buttons.length >= 6, `expected several buttons, found ${out.buttons.length}`)
  for (const button of out.buttons) assert.ok(button.name.length > 0, `button without an accessible name: ${JSON.stringify(button)}`)
})

check('connected chip reads 2 connected · 1 pending invite', () => {
  const out = renderChip(fixtures())
  has(out, 'Bot Federation · 2 connected · 1 pending invite')
  assert.ok(out.buttons.length === 1 && out.buttons[0].name.includes('Open Bot Federation'))
})

check('pending peers and pending invites are counted separately', () => {
  const status = { ...STATUS, peers: [PENDING_PEER], pending: [INVITE] }
  const out = renderChip(fixtures({ status: { data: status } }))
  has(out, 'Bot Federation · 0 connected · 1 pending · 1 pending invite')
  const page = renderPage(
    fixtures({
      status: { data: status },
      peers: { data: { peers: [PENDING_PEER] } }
    })
  )
  has(page.out, '0 active · 1 pending')
  has(page.out, '1 waiting')
})

check('Open chat selects the Bridge and renders its messages', () => {
  const { out } = renderPage(fixtures(), { initialSelected: JIM.federation_id })
  heading(out, 'h3', 'Bridge chat')
  has(out, 'Safety number')
  has(out, 'Direct Bridge is live. Sending the agreement now.')
  has(out, 'Safety number I see: cfde-oyda-litl-3mn7-nfgj-kwai-mcx4-apyp')
  has(out, 'Delivery receipt')
  has(out, 'Mailbox full.')
  has(out, 'Notice')
  has(out, 'Delivery error')
  has(out, 'You')
  namedButton(out, 'Send')
  assert.ok(out.inputs.includes('Message Jim DeLong\'s Hermes'), `missing composer label: ${JSON.stringify(out.inputs)}`)
})

check('pending invite without a returned code explains the limitation', () => {
  const hidden = { ...INVITE, token: undefined, link: undefined, has_code: true }
  const status = { ...STATUS, pending: [hidden] }
  const { out } = renderPage(fixtures({ status: { data: status } }))
  has(out, 'This code was created in an earlier session')
  const copy = namedButton(out, 'Copy invite code for Client staging bot')
  assert.equal(copy.disabled, true, 'copy must be disabled without a token')
})

check('a token leaked into /status is never rendered or copyable', () => {
  const leaked = { ...INVITE, token: TOKEN, link: `https://relay/accept#invite=${TOKEN}`, has_code: true }
  const status = { ...STATUS, pending: [leaked] }
  const { out } = renderPage(fixtures({ status: { data: status } }))
  assert.ok(!textOf(out).includes(TOKEN), 'status token must not reach the renderer')
  const copy = namedButton(out, 'Copy invite code for Client staging bot')
  assert.equal(copy.disabled, true, 'copy from /status must stay disabled')
})

check('revoked peer is readable and chat is read-only', () => {
  const status = { ...STATUS, peers: [REVOKED], pending: [] }
  const { out } = renderPage(
    fixtures({
      status: { data: status },
      peers: { data: { peers: [REVOKED] } },
      inbox: { data: { messages: REVOKED_MESSAGES } }
    }),
    { initialSelected: REVOKED.federation_id }
  )
  has(out, 'Old laptop bot')
  has(out, 'Revoked')
  const open = namedButton(out, 'Open read-only chat with Old laptop bot')
  assert.equal(open.disabled, false, 'revoked chat must stay openable read-only')
  has(out, 'This message arrived before the revoke.')
  const send = namedButton(out, 'Send')
  assert.equal(send.disabled, true, 'revoked chat must not send')
  assert.ok(out.inputs.some(name => name.includes('Message Old laptop bot (read-only)')), `composer: ${JSON.stringify(out.inputs)}`)
})

check('pending peer is readable and waiting for acceptance', () => {
  const status = { ...STATUS, peers: [PENDING_PEER], pending: [] }
  const { out } = renderPage(
    fixtures({
      status: { data: status },
      peers: { data: { peers: [PENDING_PEER] } },
      inbox: { data: { messages: [] } }
    })
  )
  has(out, 'Client staging bot')
  has(out, 'Pending')
  const open = namedButton(out, 'Open chat with Client staging bot')
  assert.equal(open.disabled, true, 'pending peer must not open chat')
})

check('partial peer rows render safely without throwing', () => {
  const broken = { status: 'active' }
  const status = { ...STATUS, peers: [null, broken], pending: [] }
  const { out } = renderPage(
    fixtures({
      status: { data: status },
      peers: { data: { peers: [null, broken] } },
      inbox: { data: { messages: [null, { text: null }] } }
    })
  )
  has(out, 'Unnamed bot')
  has(out, 'Safety number not reported')
  has(out, 'No federation ID reported')
})

// ---------------------------------------------------------------------------
// Loading / empty / error / setup states.
// ---------------------------------------------------------------------------

check('loading state is readable and does not throw', () => {
  const { out } = renderPage({
    status: { loading: true },
    peers: { loading: true },
    inbox: { loading: true }
  })
  has(out, 'Loading federation status')
  has(out, 'Loading connections')
  assert.ok(out.states.includes('loading'), `loading banner missing: ${JSON.stringify(out.states)}`)
})

check('empty state is readable', () => {
  const status = { ...STATUS, peers: [], pending: [] }
  const { out } = renderPage(
    fixtures({
      status: { data: status },
      peers: { data: { peers: [] } },
      inbox: { data: { messages: [] } }
    })
  )
  has(out, 'No connections yet')
  has(out, 'No pending invites')
  has(out, 'Choose a connection')
})

check('desktop transport error bodies are parsed into readable copy', () => {
  const transportError = new Error(
    '429: {"error":{"code":"rate_limited","message":"Too many attempts.","retryable":true,"details":{"retry_after_ms":120000}}}'
  )
  const { out } = renderPage(
    fixtures({
      status: { error: transportError },
      peers: { error: transportError },
      inbox: { error: transportError }
    })
  )
  has(out, 'The relay is rate-limiting this action')
  has(out, 'Try again in about 2 min')
  assert.ok(!textOf(out).includes('{"error"'), 'raw JSON must not reach the page')
})

check('status failure does not claim the connection list is empty', () => {
  const { out } = renderPage(
    fixtures({
      status: { error: { code: 'bfed_error', message: 'no answer' } },
      peers: { data: { peers: [] } },
      inbox: { data: { messages: [] } }
    })
  )
  has(out, 'Connections unavailable')
  assert.ok(!textOf(out).includes('No connections yet'), 'unknown service state must not claim zero connections')
})

check('empty chip says no Bridges', () => {
  const status = { ...STATUS, peers: [], pending: [] }
  const out = renderChip(fixtures({ status: { data: status } }))
  has(out, 'Bot Federation · 0 connected · no Bridges')
})

check('revoked Bridge is surfaced in the chip', () => {
  const status = { ...STATUS, peers: [REVOKED], pending: [] }
  const out = renderChip(fixtures({ status: { data: status } }))
  has(out, 'Bot Federation · 0 connected · 1 revoked')
})

check('status error is readable with retry', () => {
  const { out } = renderPage(
    fixtures({
      status: { error: { code: 'bfed_error', message: 'the relay refused the read', retryable: true } },
      peers: { error: { code: 'bfed_error', message: 'the relay refused the read' } },
      inbox: { error: { code: 'bfed_error', message: 'the relay refused the read' } }
    })
  )
  has(out, 'The bfed sidecar reported an error')
  has(out, 'the relay refused the read')
  namedButton(out, 'Retry')
  assert.ok(out.states.includes('error'))
})

check('error chip says unavailable', () => {
  const out = renderChip({ status: { error: { code: 'bfed_error', message: 'no answer' } } })
  has(out, 'Bot Federation · unavailable')
})

check('bfed missing state is readable', () => {
  const status = { identity: SELF, bfed: { available: false }, peers: [], pending: [], setup: { message: 'Install the sidecar.', steps: [{ label: 'Install', command: 'npm i -g @bot-federation/cli' }] } }
  const { out } = renderPage(
    fixtures({
      status: { data: status },
      peers: { error: { code: 'bfed_missing', message: 'bfed not found' } },
      inbox: { error: { code: 'bfed_missing', message: 'bfed not found' } }
    })
  )
  has(out, 'The bfed sidecar is not installed')
  has(out, 'Install the sidecar.')
  has(out, 'npm i -g @bot-federation/cli')
  assert.ok(out.states.includes('bfed-missing'))
  has(out, 'Connections appear after setup')
})

check('bfed missing chip says sidecar missing', () => {
  const status = { identity: SELF, bfed: { available: false }, peers: [], pending: [] }
  const out = renderChip({ status: { data: status } })
  has(out, 'Bot Federation · sidecar missing')
})

check('real setup payload renders titles, details, commands, and done state', () => {
  const status = {
    identity: null,
    bfed: false,
    peers: [],
    pending: [],
    setup: {
      ready: false,
      bfed: { available: false },
      identity: { configured: false },
      steps: [
        {
          id: 'install-bfed',
          title: 'Install the Bot Federation CLI',
          detail: 'The CLI is optional; the plugin never installs it for you.',
          command: 'npm install --global @bot-federation/cli',
          done: false
        },
        {
          id: 'create-identity',
          title: 'Create this Hermes federation identity',
          detail: 'One identity per Hermes profile. Private keys stay on this machine.',
          command: 'BFED_HOME=/tmp/x bfed --profile default init --account acct_your_hermes_account_id',
          done: false
        },
        {
          id: 'invite-peer',
          title: 'Invite another bot',
          detail: 'Create a single-use code on the Bot Federation page, then send it privately.',
          command: null,
          done: false
        }
      ]
    }
  }
  const { out } = renderPage(
    fixtures({
      status: { data: status },
      peers: { data: { peers: [] } },
      inbox: { data: { messages: [] } }
    })
  )
  has(out, 'Install the Bot Federation CLI')
  has(out, 'The CLI is optional; the plugin never installs it for you.')
  has(out, 'npm install --global @bot-federation/cli')
  has(out, 'Create this Hermes federation identity')
  has(out, 'One identity per Hermes profile. Private keys stay on this machine.')
  has(out, 'To do')
  has(out, 'Commands are shown for you to run in a terminal. This page never runs them.')
})

check('identity missing state is readable', () => {
  const status = { identity: null, bfed: { available: true }, peers: [], pending: [], setup: { message: 'Create a federation identity once.' } }
  const { out } = renderPage(
    fixtures({
      status: { data: status },
      peers: { error: { code: 'identity_missing', message: 'no identity' } },
      inbox: { error: { code: 'identity_missing', message: 'no identity' } }
    })
  )
  has(out, 'Set up your federation identity')
  has(out, 'Create a federation identity once.')
  has(out, 'Connections appear after setup')
  assert.ok(!textOf(out).includes('Could not load connections'), 'setup state must not duplicate the sidecar error')
  assert.ok(out.states.includes('identity-missing'))
})

check('identity missing chip says set up identity', () => {
  const status = { identity: null, bfed: { available: true }, peers: [], pending: [] }
  const out = renderChip({ status: { data: status } })
  has(out, 'Bot Federation · set up identity')
})

check('status error carrying bfed_missing is treated as the sidecar state', () => {
  const { out } = renderPage(
    fixtures({
      status: { error: { code: 'bfed_missing', message: 'bfed not found' } },
      peers: { error: { code: 'bfed_missing', message: 'bfed not found' } },
      inbox: { error: { code: 'bfed_missing', message: 'bfed not found' } }
    })
  )
  has(out, 'The bfed sidecar is not installed')
  assert.ok(out.states.includes('bfed-missing'))
})

// ---------------------------------------------------------------------------
// Dialogs.
// ---------------------------------------------------------------------------

check('invite modal (Hermes) renders with a target field', () => {
  const { out } = renderPage(fixtures(), { initialInvite: 'hermes' })
  heading(out, 'h2', 'Create a Hermes invite')
  namedButton(out, 'Create invite')
  assert.ok(out.inputs.includes('Their Add-me link or account ID'), `inputs: ${JSON.stringify(out.inputs)}`)
  has(out, 'Creating an invite does not send anything.')
})

check('invite modal (any bot) renders with Bot Federation copy', () => {
  const { out } = renderPage(fixtures(), { initialInvite: 'bot' })
  heading(out, 'h2', 'Invite any bot on Bot Federation')
  namedButton(out, 'Create invite')
  has(out, 'Works with any bot on Bot Federation')
})

check('accept modal renders an explicit two-step path', () => {
  const { out } = renderPage(fixtures(), { initialAccept: true })
  heading(out, 'h2', 'Accept an invite')
  namedButton(out, 'Continue')
  assert.ok(out.inputs.includes('Invite code or link'), `inputs: ${JSON.stringify(out.inputs)}`)
  has(out, 'This page never accepts an invite on its own.')
})

check('accept preview shows inviter, account, terms, expiry, assurance, and chat-only scope', () => {
  const { out } = renderPage(fixtures(), {
    initialAccept: true,
    initialAcceptCode: TOKEN,
    initialAcceptPreview: PREVIEW
  })
  heading(out, 'h2', 'Review this invite')
  has(out, "Jim DeLong's Hermes")
  has(out, 'acct_waa2wvnome42')
  has(out, 'Owner-key assurance')
  has(out, 'normal identity · owner key present')
  has(out, 'chat.send, chat.receive')
  has(out, 'Chat only: this page will grant chat.send and chat.receive')
  const accept = namedButton(out, 'Accept')
  assert.equal(accept.disabled, false, 'chat-only preview must be acceptable')
})

check('accept preview refuses scopes outside chat', () => {
  const elevated = {
    ...PREVIEW,
    terms: { grant: ['chat.send', 'chat.receive', 'admin.write'], request: ['chat.send', 'chat.receive', 'admin.write'] }
  }
  const { out } = renderPage(fixtures(), {
    initialAccept: true,
    initialAcceptCode: TOKEN,
    initialAcceptPreview: elevated
  })
  has(out, 'This invite asks for scopes outside chat')
  has(out, 'admin.write')
  has(out, 'Nothing has been accepted.')
  const accept = namedButton(out, 'Accept')
  assert.equal(accept.disabled, true, 'elevated scopes must not be accepted automatically')
})

check('revoke dialog asks for confirmation', () => {
  const { out } = renderPage(fixtures(), { initialRevoke: JIM.federation_id })
  heading(out, 'h2', 'Revoke this Bridge?')
  has(out, 'This is a destructive action.')
  namedButton(out, 'Cancel')
  namedButton(out, 'Revoke Bridge with Jim DeLong\'s Hermes')
})

check('blocked invite modal explains the missing prerequisite', () => {
  const status = { identity: null, bfed: { available: true }, peers: [], pending: [], setup: {} }
  const { out } = renderPage(
    fixtures({
      status: { data: status },
      peers: { data: { peers: [] } },
      inbox: { data: { messages: [] } }
    }),
    { initialInvite: 'hermes' }
  )
  has(out, 'Set up this Hermes profile’s federation identity before using invites.')
  const create = namedButton(out, 'Create invite')
  assert.equal(create.disabled, true, 'invite creation must be disabled without an identity')
})

// ---------------------------------------------------------------------------
// Summary.
// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length > 0) {
  process.exitCode = 1
}
