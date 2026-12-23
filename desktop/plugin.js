/**
 * Bot Federation — Hermes desktop half.
 *
 * Plain ESM, loaded uncompiled. The only imports are `@hermes/plugin-sdk`,
 * `react`, and `react/jsx-runtime`; the file never uses JSX syntax, never
 * shells out, and never invokes `bfed`. Every byte of data comes from this
 * plugin's own REST namespace (`ctx.rest` → `/api/plugins/bot-federation/…`).
 *
 * Registered surfaces:
 *   - route        /bot-federation
 *   - sidebar nav  Bot Federation
 *   - palette      Bot Federation: Open
 *   - status bar   connection-health chip (right side)
 *
 * See README.md and SECURITY.md for the contract. Theme variables only; no
 * colour literals.
 */

import {
  host,
  PALETTE_AREA,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  STATUSBAR_AREAS,
  useMutation,
  useQuery,
  useQueryClient
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useCallback, useEffect, useRef, useState } from 'react'

const PLUGIN_ID = 'bot-federation'
const ROUTE = '/bot-federation'
const QUERY_ROOT = 'bot-federation'

// Poll no faster than 15 s (contract). Chips/status outside a page may keep
// polling while the page is closed, so stay deliberately calm. The inbox is
// deliberately NOT polled: GET /inbox reads a local cache and POST
// /inbox/fetch is the only path that drains the relay.
const STATUS_INTERVAL_MS = 30000
const PEERS_INTERVAL_MS = 30000

// The only scopes this page will ever grant. Accept is chat-only; an invite
// that asks for anything else is refused with an explanation rather than
// silently elevated by this renderer.
const CHAT_SCOPES = ['chat.send', 'chat.receive']

const MESSAGE_LIMIT = 8000
const INVITE_CODE_RE = /^bfi_[A-Za-z0-9_-]{20,200}$/
const INVITE_CODE_SCAN_RE = /bfi_[A-Za-z0-9_-]{20,200}/

// Module-level context. The desktop host loads exactly one instance of this
// plugin, and register() runs before any contribution renders.
let PLUGIN_CTX = null

// ---------------------------------------------------------------------------
// Element helper. `react/jsx-runtime` takes children inside props, so a tiny
// wrapper keeps the page readable without JSX syntax. `key` must be the third
// argument, never a prop.
// ---------------------------------------------------------------------------

function h(type, props, ...children) {
  const next = {}
  let key

  if (props) {
    for (const name of Object.keys(props)) {
      if (name === 'key') key = props[name]
      else next[name] = props[name]
    }
  }

  if (children.length === 1) next.children = children[0]
  else if (children.length > 1) next.children = children

  return children.length > 1 ? jsxs(type, next, key) : jsx(type, next, key)
}

// ---------------------------------------------------------------------------
// Theme-only style tokens. Every colour below is a `var(--ui-…)` theme
// variable; there are no hex/rgb/hsl literals anywhere in this file.
// ---------------------------------------------------------------------------

const S = {
  page: {
    boxSizing: 'border-box',
    minHeight: '100%',
    padding: '24px clamp(16px, 3vw, 30px) 40px',
    color: 'var(--ui-text-primary)',
    fontFamily: 'inherit',
    fontSize: 14,
    lineHeight: 1.5
  },
  inner: { maxWidth: 1180, margin: '0 auto' },
  header: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 18,
    flexWrap: 'wrap',
    marginBottom: 18
  },
  eyebrow: {
    margin: 0,
    fontSize: 11,
    fontWeight: 700,
    letterSpacing: '0.14em',
    textTransform: 'uppercase',
    color: 'var(--ui-accent)'
  },
  h1: {
    margin: '4px 0 6px',
    fontSize: 'clamp(22px, 3vw, 28px)',
    lineHeight: 1.15,
    letterSpacing: '-0.02em',
    fontWeight: 700
  },
  h2: { margin: 0, fontSize: 18, lineHeight: 1.25, fontWeight: 650 },
  h3: { margin: 0, fontSize: 15, lineHeight: 1.3, fontWeight: 650 },
  lede: { margin: 0, maxWidth: 660, color: 'var(--ui-text-secondary)' },
  headerActions: { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' },
  columns: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', gap: 18 },
  colMain: { flex: '1 1 560px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 18 },
  colSide: { flex: '0 1 360px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 18 },
  card: {
    border: '1px solid var(--ui-stroke-secondary)',
    borderRadius: 12,
    background: 'var(--ui-surface-primary)',
    minWidth: 0
  },
  cardHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    flexWrap: 'wrap',
    padding: '14px 16px',
    borderBottom: '1px solid var(--ui-stroke-secondary)'
  },
  cardBody: { padding: 16 },
  sub: { color: 'var(--ui-text-tertiary)', fontSize: 12 },
  help: { margin: '6px 0 0', color: 'var(--ui-text-tertiary)', fontSize: 12, lineHeight: 1.45 },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    padding: '14px 16px',
    borderTop: '1px solid var(--ui-stroke-secondary)',
    flexWrap: 'wrap'
  },
  rowFirst: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    padding: '14px 16px',
    flexWrap: 'wrap'
  },
  avatar: {
    width: 38,
    height: 38,
    flex: '0 0 auto',
    borderRadius: 10,
    display: 'grid',
    placeItems: 'center',
    border: '1px solid var(--ui-stroke-secondary)',
    color: 'var(--ui-accent)',
    fontSize: 13,
    fontWeight: 700
  },
  name: { fontWeight: 650, overflowWrap: 'anywhere' },
  metaRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    flexWrap: 'wrap',
    marginTop: 4,
    color: 'var(--ui-text-secondary)',
    fontSize: 12
  },
  mono: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: 11,
    color: 'var(--ui-text-secondary)',
    overflowWrap: 'anywhere'
  },
  monoStrong: {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: 11,
    color: 'var(--ui-text-primary)',
    overflowWrap: 'anywhere'
  },
  rowActions: { display: 'flex', gap: 8, alignItems: 'center', marginLeft: 'auto', flexWrap: 'wrap' },
  pill: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    padding: '2px 8px',
    borderRadius: 999,
    border: '1px solid var(--ui-stroke-secondary)',
    color: 'var(--ui-text-secondary)',
    fontSize: 11,
    whiteSpace: 'nowrap'
  },
  pillActive: { color: 'var(--ui-accent)', borderColor: 'var(--ui-accent)' },
  pillRevoked: { color: 'var(--ui-text-tertiary)' },
  dot: {
    width: 7,
    height: 7,
    borderRadius: 999,
    background: 'var(--ui-accent)',
    display: 'inline-block',
    flex: '0 0 auto'
  },
  dotMuted: { background: 'var(--ui-text-tertiary)' },
  dotHollow: {
    background: 'transparent',
    border: '1px solid var(--ui-text-secondary)'
  },
  banner: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 14,
    flexWrap: 'wrap',
    padding: '14px 16px',
    marginBottom: 18,
    border: '1px solid var(--ui-stroke-secondary)',
    borderRadius: 12,
    background: 'var(--ui-surface-primary)'
  },
  bannerText: { minWidth: 0, flex: '1 1 420px' },
  bannerTitle: { margin: 0, fontWeight: 650, color: 'var(--ui-text-primary)' },
  bannerBody: { margin: '4px 0 0', color: 'var(--ui-text-secondary)' },
  setupList: { margin: '8px 0 0', paddingLeft: 18, color: 'var(--ui-text-secondary)' },
  setupItem: { margin: '4px 0', overflowWrap: 'anywhere' },
  empty: { padding: 18, color: 'var(--ui-text-secondary)' },
  emptyTitle: { margin: 0, fontWeight: 650, color: 'var(--ui-text-primary)' },
  chatHead: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    flexWrap: 'wrap',
    padding: '12px 14px',
    borderBottom: '1px solid var(--ui-stroke-secondary)'
  },
  chatBody: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    padding: 14,
    minHeight: 150,
    maxHeight: 340,
    overflowY: 'auto'
  },
  bubble: {
    maxWidth: '88%',
    padding: '8px 11px',
    borderRadius: 10,
    border: '1px solid var(--ui-stroke-secondary)',
    color: 'var(--ui-text-primary)',
    fontSize: 13,
    lineHeight: 1.45,
    overflowWrap: 'anywhere',
    whiteSpace: 'pre-wrap'
  },
  bubbleOut: { alignSelf: 'flex-end', borderColor: 'var(--ui-accent)' },
  bubbleIn: { alignSelf: 'flex-start' },
  bubbleMeta: { color: 'var(--ui-text-tertiary)', fontSize: 10, marginBottom: 3 },
  safety: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
    padding: '9px 14px',
    borderTop: '1px solid var(--ui-stroke-secondary)',
    color: 'var(--ui-text-tertiary)',
    fontSize: 11
  },
  composer: {
    display: 'flex',
    gap: 8,
    alignItems: 'flex-end',
    padding: '10px 12px',
    borderTop: '1px solid var(--ui-stroke-secondary)',
    flexWrap: 'wrap'
  },
  input: {
    boxSizing: 'border-box',
    minHeight: 44,
    width: '100%',
    padding: '10px 12px',
    borderRadius: 8,
    border: '1px solid var(--ui-stroke-secondary)',
    background: 'transparent',
    color: 'var(--ui-text-primary)',
    font: 'inherit',
    fontSize: 13
  },
  inputMono: {
    boxSizing: 'border-box',
    minHeight: 44,
    width: '100%',
    padding: '10px 12px',
    borderRadius: 8,
    border: '1px solid var(--ui-stroke-secondary)',
    background: 'transparent',
    color: 'var(--ui-text-primary)',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: 12
  },
  textarea: {
    boxSizing: 'border-box',
    minHeight: 84,
    width: '100%',
    padding: '10px 12px',
    borderRadius: 8,
    border: '1px solid var(--ui-stroke-secondary)',
    background: 'transparent',
    color: 'var(--ui-text-primary)',
    font: 'inherit',
    fontSize: 13,
    resize: 'vertical'
  },
  field: { marginBottom: 14 },
  label: { display: 'block', marginBottom: 6, fontWeight: 600, color: 'var(--ui-text-primary)' },
  errorBox: {
    marginTop: 10,
    padding: '10px 12px',
    border: '1px solid var(--ui-stroke-secondary)',
    borderRadius: 8,
    color: 'var(--ui-text-primary)',
    fontSize: 13
  },
  inlineError: { margin: '8px 0 0', color: 'var(--ui-text-secondary)', fontSize: 12 },
  overlay: {
    position: 'fixed',
    inset: 0,
    zIndex: 40,
    background: 'var(--ui-surface-primary)',
    opacity: 0.9
  },
  modalWrap: {
    position: 'fixed',
    inset: 0,
    zIndex: 41,
    display: 'grid',
    placeItems: 'center',
    padding: 18,
    overflowY: 'auto'
  },
  modal: {
    boxSizing: 'border-box',
    width: 'min(600px, 100%)',
    maxHeight: '90vh',
    overflowY: 'auto',
    borderRadius: 14,
    border: '1px solid var(--ui-stroke-secondary)',
    background: 'var(--ui-surface-primary)',
    color: 'var(--ui-text-primary)',
    outline: 'none'
  },
  modalHead: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 12,
    padding: '16px 18px 0'
  },
  modalBody: { padding: '14px 18px' },
  modalFoot: {
    display: 'flex',
    justifyContent: 'flex-end',
    gap: 10,
    flexWrap: 'wrap',
    padding: '0 18px 18px'
  },
  steps: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 10 },
  step: { padding: 12, border: '1px solid var(--ui-stroke-secondary)', borderRadius: 10 },
  stepN: { fontSize: 11, fontWeight: 700, letterSpacing: '0.08em', color: 'var(--ui-accent)' },
  stepT: { marginTop: 5, fontWeight: 650, color: 'var(--ui-text-primary)' },
  stepD: { marginTop: 3, color: 'var(--ui-text-secondary)', fontSize: 12 },
  list: { margin: 0, paddingLeft: 18, color: 'var(--ui-text-secondary)' },
  listItem: { margin: '6px 0' },
  planRow: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' },
  planPrice: { fontWeight: 700, fontSize: 18 },
  footer: {
    display: 'flex',
    justifyContent: 'space-between',
    gap: 10,
    flexWrap: 'wrap',
    marginTop: 18,
    color: 'var(--ui-text-tertiary)',
    fontSize: 11
  },
  chip: {
    boxSizing: 'border-box',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 7,
    height: '100%',
    minHeight: 0,
    maxWidth: '100%',
    minWidth: 0,
    padding: '0 10px',
    borderRadius: 999,
    border: '1px solid var(--ui-stroke-secondary)',
    background: 'transparent',
    color: 'var(--ui-text-secondary)',
    font: 'inherit',
    fontSize: 12,
    lineHeight: 1.1,
    cursor: 'pointer',
    overflow: 'hidden',
    whiteSpace: 'nowrap'
  },
  chipText: {
    display: 'block',
    minWidth: 0,
    flex: '0 1 auto',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap'
  },
  identityBar: {
    display: 'flex',
    alignItems: 'center',
    gap: 10,
    flexWrap: 'wrap',
    padding: '10px 12px',
    marginBottom: 18,
    border: '1px solid var(--ui-stroke-secondary)',
    borderRadius: 10,
    background: 'var(--ui-surface-primary)',
    color: 'var(--ui-text-secondary)',
    fontSize: 12
  }
}

const BTN = {
  minHeight: 44,
  padding: '10px 16px',
  borderRadius: 10,
  border: '1px solid var(--ui-stroke-secondary)',
  background: 'transparent',
  color: 'var(--ui-text-primary)',
  font: 'inherit',
  fontSize: 14,
  fontWeight: 600,
  cursor: 'pointer'
}

const BTN_PRIMARY = {
  ...BTN,
  borderColor: 'var(--ui-accent)',
  background: 'var(--ui-accent)',
  color: 'var(--ui-surface-primary)'
}

const BTN_QUIET = {
  ...BTN,
  padding: '10px 12px',
  borderColor: 'transparent',
  color: 'var(--ui-text-secondary)'
}

const BTN_DISABLED = {
  opacity: 0.6,
  cursor: 'not-allowed',
  background: 'transparent',
  borderColor: 'var(--ui-stroke-secondary)',
  color: 'var(--ui-text-tertiary)'
}

function buttonStyle(kind, extra, disabled) {
  const base = kind === 'primary' ? BTN_PRIMARY : kind === 'quiet' ? BTN_QUIET : BTN
  return { ...base, ...(disabled ? BTN_DISABLED : null), ...(extra || null) }
}

// ---------------------------------------------------------------------------
// Small formatting / normalisation helpers. Every one of them tolerates a
// missing or malformed field: the page must never throw on partial data.
// ---------------------------------------------------------------------------

function asArray(value) {
  return Array.isArray(value) ? value : []
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function peerList(data) {
  if (!data) return []
  if (Array.isArray(data)) return data
  if (Array.isArray(data.peers)) return data.peers
  if (Array.isArray(data.connections)) return data.connections
  return []
}

function inviteList(data) {
  // Retained for payloads that wrap pending invites; /status returns the raw
  // array today.
  if (!data) return []
  if (Array.isArray(data)) return data
  if (Array.isArray(data.invites)) return data.invites
  if (Array.isArray(data.pending)) return data.pending
  return []
}

function messageList(data) {
  if (!data) return []
  if (Array.isArray(data)) return data
  if (Array.isArray(data.messages)) return data.messages
  if (Array.isArray(data.inbox)) return data.inbox
  return []
}

function federationId(peer) {
  if (!isPlainObject(peer)) return ''
  const value = peer.federation_id || peer.federationId || peer.fed_id || peer.id
  return typeof value === 'string' ? value : ''
}

function peerAccount(peer) {
  if (!isPlainObject(peer)) return ''
  const value = (isPlainObject(peer.peer) ? peer.peer.account_id : '') || peer.account_id || peer.inviter_account_id || ''
  return typeof value === 'string' ? value : ''
}

function peerName(peer) {
  if (!isPlainObject(peer)) return 'Unnamed bot'
  const raw = peer.label || peer.name || (isPlainObject(peer.peer) ? peer.peer.label || peer.peer.name : '')
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  const account = peerAccount(peer)
  if (account) return `Unnamed bot (${shortId(account, 8, 4)})`
  const botId = (isPlainObject(peer.peer) ? peer.peer.bot_id : '') || peer.bot_id || ''
  if (typeof botId === 'string' && botId) return `Unnamed bot (${shortId(botId, 8, 4)})`
  return 'Unnamed bot'
}

function peerBotId(peer) {
  if (!isPlainObject(peer)) return ''
  const value = (isPlainObject(peer.peer) ? peer.peer.bot_id : '') || peer.bot_id || ''
  return typeof value === 'string' ? value : ''
}

function peerStatus(peer) {
  if (!isPlainObject(peer)) return 'unknown'
  const raw = String(peer.status || peer.state || '').toLowerCase()
  if (raw === 'active' || raw === 'connected' || raw === 'live') return 'active'
  if (raw === 'pending' || raw === 'invited' || raw === 'waiting') return 'pending'
  if (raw === 'revoked' || raw === 'rejected' || raw === 'closed') return 'revoked'
  return raw || 'unknown'
}

function statusLabel(status) {
  if (status === 'active') return 'Active'
  if (status === 'pending') return 'Pending'
  if (status === 'revoked') return 'Revoked'
  return status === 'unknown' ? 'Unknown' : capitalize(status)
}

function statusPillStyle(status) {
  if (status === 'active') return S.pillActive
  if (status === 'revoked') return S.pillRevoked
  return null
}

function statusDotStyle(status) {
  if (status === 'active') return S.dot
  if (status === 'pending') return { ...S.dot, ...S.dotHollow }
  return { ...S.dot, ...S.dotMuted }
}

function peerType(peer) {
  if (!isPlainObject(peer)) return 'Bot'
  const raw =
    peer.type ||
    peer.kind ||
    peer.client ||
    (isPlainObject(peer.peer) ? peer.peer.type || peer.peer.kind || peer.peer.client : '') ||
    ''
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return 'Bot'
  const lower = text.toLowerCase().replace(/[_-]+/g, ' ')
  if (lower.includes('hermes')) return 'Hermes'
  if (lower === 'ai' || lower.includes('other ai') || lower.includes('other bot') || lower.includes('generic')) return 'Other AI'
  return capitalize(lower)
}

function inviteType(invite) {
  if (!isPlainObject(invite)) return 'Invite'
  const raw = invite.type || invite.kind || invite.client || ''
  if (typeof raw === 'string' && raw.trim()) {
    const mapped = peerType({ type: raw })
    return mapped
  }
  return 'Invite'
}

function safetyNumber(peer) {
  if (!isPlainObject(peer)) return ''
  const value =
    peer.safety_number ||
    peer.safetyNumber ||
    (isPlainObject(peer.peer) ? peer.peer.safety_number : '') ||
    ''
  return typeof value === 'string' ? value : ''
}

function shortId(value, head = 8, tail = 5) {
  const text = typeof value === 'string' ? value : ''
  if (!text) return ''
  if (text.length <= head + tail + 1) return text
  return `${text.slice(0, head)}…${text.slice(-tail)}`
}

function capitalize(value) {
  const text = String(value || '')
  if (!text) return ''
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function initials(name) {
  const words = String(name || '')
    .replace(/[^\p{L}\p{N} ]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  if (words.length === 0) return 'BF'
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return `${words[0].charAt(0)}${words[1].charAt(0)}`.toUpperCase()
}

function toMillis(value) {
  if (value == null || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    if (/^\d+$/.test(text)) return toMillis(Number(text))
    const parsed = Date.parse(text)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function timeAgo(value) {
  const ms = toMillis(value)
  if (!ms) return ''
  const diff = Math.max(0, Date.now() - ms)
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days} d ago`
  try {
    return new Date(ms).toLocaleDateString()
  } catch {
    return ''
  }
}

function formatExpiry(value) {
  const ms = toMillis(value)
  if (!ms) return 'Expiry not reported'
  const diff = ms - Date.now()
  if (diff <= 0) return 'Expired'
  const minutes = Math.ceil(diff / 60000)
  if (minutes < 60) return `Expires in ${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `Expires in ${hours} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`
  return `Expires in ${Math.floor(hours / 24)} d`
}

function msgFederationId(message) {
  if (!isPlainObject(message)) return ''
  const value = message.federation_id || message.federationId || message.fed_id
  return typeof value === 'string' ? value : ''
}

function msgKind(message) {
  if (!isPlainObject(message)) return 'message'
  return typeof message.kind === 'string' && message.kind ? message.kind : 'message'
}

function msgText(message) {
  if (!isPlainObject(message)) return ''
  if (msgKind(message) === 'error' && isPlainObject(message.error)) {
    const errorText = message.error.message
    if (typeof errorText === 'string') return errorText
  }
  if (msgKind(message) === 'notice' && isPlainObject(message.notice)) {
    const noticeText = message.notice.message ?? message.notice.text
    if (typeof noticeText === 'string') return noticeText
  }
  const value = message.text ?? message.body ?? message.message
  return typeof value === 'string' ? value : ''
}

function msgTime(message) {
  if (!isPlainObject(message)) return null
  return message.received_at ?? message.ts ?? message.sent_at ?? message.created_at ?? message.timestamp ?? message.time ?? null
}

function msgSenderId(message) {
  if (!isPlainObject(message)) return ''
  const value =
    message.from_bot_id ||
    message.sender_bot_id ||
    message.from ||
    message.sender ||
    message.author ||
    ''
  return typeof value === 'string' ? value : ''
}

function msgSenderLabel(message) {
  if (!isPlainObject(message)) return 'Peer'
  const value = message.from_label || message.sender_label || message.sender_name || ''
  if (typeof value === 'string' && value.trim()) return value.trim()
  return ''
}

function isOutgoing(message, identity) {
  if (!isPlainObject(message)) return false
  const direction = String(message.direction || message.dir || '').toLowerCase()
  if (direction === 'out' || direction === 'outgoing' || direction === 'sent') return true
  if (direction === 'in' || direction === 'incoming' || direction === 'received') return false
  const selfId = identityBotId(identity)
  const from = msgSenderId(message)
  return Boolean(selfId && from && selfId === from)
}

function identityBotId(identity) {
  if (!identity) return ''
  if (typeof identity === 'string') return identity
  if (!isPlainObject(identity)) return ''
  return identity.bot_id || identity.botId || identity.id || identity.account_id || identity.accountId || ''
}

function identityAccount(identity) {
  if (!isPlainObject(identity)) return ''
  return identity.account_id || identity.accountId || ''
}

function identityLabel(identity) {
  if (!isPlainObject(identity)) return ''
  return identity.label || identity.name || ''
}

function identityAddMeLink(identity) {
  if (!isPlainObject(identity)) return ''
  const value =
    identity.add_me_url ||
    identity.add_me_link ||
    identity.addme_url ||
    identity.addme_link ||
    identity.add_url ||
    identity.profile_url ||
    ''
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim()) ? value.trim() : ''
}

function safeText(value) {
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function scopeList(value) {
  if (!Array.isArray(value)) return []
  return value.filter(scope => typeof scope === 'string' && scope.trim()).map(scope => scope.trim())
}

function termsOf(value) {
  const source = isPlainObject(value) ? value : {}
  const terms = isPlainObject(source.terms) ? source.terms : source
  return {
    grant: scopeList(terms.grant),
    request: scopeList(terms.request)
  }
}

function nonChatScopes(terms) {
  const all = new Set([...scopeList(terms && terms.grant), ...scopeList(terms && terms.request)])
  return [...all].filter(scope => !CHAT_SCOPES.includes(scope))
}

function scopeSummary(terms) {
  const all = [...new Set([...scopeList(terms && terms.grant), ...scopeList(terms && terms.request)])]
  return all.length ? all.join(', ') : 'No scopes reported'
}

function latestMessage(messages, fedId) {
  let best = null
  let bestMs = -1
  for (const message of messages) {
    if (msgFederationId(message) !== fedId) continue
    const ms = toMillis(msgTime(message))
    const score = ms == null ? -1 : ms
    if (!best || score > bestMs) {
      best = message
      bestMs = score
    }
  }
  return best
}

function messagesFor(messages, fedId) {
  const rows = messages
    .filter(message => msgFederationId(message) === fedId)
    .map((message, index) => ({ message, index }))
  rows.sort((a, b) => {
    const am = toMillis(msgTime(a.message))
    const bm = toMillis(msgTime(b.message))
    if (am == null && bm == null) return a.index - b.index
    if (am == null) return -1
    if (bm == null) return 1
    return am - bm
  })
  return rows.map(row => row.message)
}

// ---------------------------------------------------------------------------
// Error handling. `ctx.rest` failures arrive as an Error, sometimes with a
// body attached; the API's structured shape is {error:{code,message,…}}.
// ---------------------------------------------------------------------------

function normalizeError(error) {
  if (!error) return { code: '', message: '', retryable: false, details: null }
  if (typeof error === 'string') return { code: '', message: error, retryable: false, details: null }

  let body = error.body ?? error.data ?? error.response ?? error.detail ?? null
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body)
    } catch {
      body = null
    }
  }

  let api = null
  if (isPlainObject(body)) {
    api = isPlainObject(body.error) ? body.error : body
  }

  let message = typeof error.message === 'string' ? error.message.trim() : ''
  if (!message && api && typeof api.message === 'string') message = api.message

  if (message) {
    // The desktop transport rejects with `"<status>: <body>"`; the plugin API's
    // body is JSON. Parse the body so the friendly message, structured code,
    // and retry details reach the page instead of a raw JSON blob.
    const start = message.indexOf('{')
    if (start >= 0) {
      try {
        const parsed = JSON.parse(message.slice(start))
        if (isPlainObject(parsed.error)) api = parsed.error
        else if (isPlainObject(parsed)) api = parsed
        if (api && typeof api.message === 'string') message = api.message
      } catch {
        // keep the raw message
      }
    }
  }

  let code = ''
  if (typeof error.code === 'string') code = error.code
  else if (api && typeof api.code === 'string') code = api.code
  else {
    const match = message.match(/"code"\s*:\s*"([a-z_]+)"/i)
    if (match) code = match[1]
  }

  let retryable = Boolean(error.retryable || (api && api.retryable))
  let details = (api && api.details) || error.details || null

  return { code: code || '', message: message || '', retryable, details }
}

function describeError(error, fallbackTitle) {
  const info = error && error.code !== undefined ? error : normalizeError(error)
  const title = fallbackTitle || 'Something went wrong'
  const raw = info.message || ''

  switch (info.code) {
    case 'bfed_missing':
      return {
        title: 'The bfed sidecar is not installed',
        body: 'This page reads and writes federation data through bfed on the Hermes host. Install the sidecar, then retry.',
        next: ''
      }
    case 'identity_missing':
      return {
        title: 'No federation identity yet',
        body: 'This Hermes profile does not have a Bot Federation identity. Create one once, then retry.',
        next: ''
      }
    case 'invalid_target':
      return {
        title: 'That target is not valid',
        body: 'Paste the other bot’s Add-me link or its acct_… account ID.',
        next: raw
      }
    case 'invalid_code':
      return {
        title: 'That invite code is not valid',
        body: 'Check the code or link and try again. Codes are single use and expire.',
        next: raw
      }
    case 'invalid_federation':
      return {
        title: 'That Bridge is not available',
        body: 'It may have been revoked, or the federation ID is wrong. Refresh the page.',
        next: raw
      }
    case 'invalid_message':
      return {
        title: 'That message cannot be sent',
        body: `Messages must be 1–${MESSAGE_LIMIT} characters and cannot contain NUL bytes.`,
        next: raw
      }
    case 'rate_limited': {
      const retryMs = info.details && Number(info.details.retry_after_ms)
      const wait = Number.isFinite(retryMs) && retryMs > 0 ? ` Try again in about ${Math.ceil(retryMs / 60000)} min.` : ' Wait before trying again.'
      return {
        title: 'The relay is rate-limiting this action',
        body: `Repeated attempts make the wait longer. Nothing was sent.${wait}`,
        next: raw
      }
    }
    case 'human_approval_required':
      if (info.details && info.details.reason === 'confirm_required') {
        return {
          title: 'A confirmation is required',
          body: 'This action must be confirmed by the person using this page. Nothing was changed.',
          next: ''
        }
      }
      return {
        title: 'A one-time passkey approval is needed',
        body: 'The relay wants a passkey for this invite. This page will not fake an acceptance.',
        next: 'Open the invite link in your browser, complete the passkey step, then return here.'
      }
    case 'timeout':
      return {
        title: 'The relay did not answer in time',
        body: 'The request may not have completed. Check the list before retrying.',
        next: raw
      }
    case 'bfed_error':
      return {
        title: 'The bfed sidecar reported an error',
        body: raw || 'The sidecar exited without a readable message.',
        next: 'Check the sidecar installation and retry.'
      }
    default:
      return {
        title,
        body: raw || 'No details were returned by the federation service.',
        next: ''
      }
  }
}

function bfedState(status, error) {
  if (error && error.code === 'bfed_missing') return 'missing'
  const value = status ? status.bfed : null
  if (value == null) return 'unknown'
  if (value === false) return 'missing'
  if (typeof value === 'string') {
    return value.toLowerCase().includes('missing') ? 'missing' : 'ok'
  }
  if (isPlainObject(value)) {
    if (value.available === false || value.ok === false || value.found === false || value.installed === false) return 'missing'
    if (value.error === 'bfed_missing') return 'missing'
    if (value.status === 'missing' || value.state === 'missing') return 'missing'
    return 'ok'
  }
  return 'ok'
}

function identityState(status, error) {
  if (error && error.code === 'identity_missing') return 'missing'
  if (!status) return 'unknown'
  const identity = status.identity
  if (!identity) return 'missing'
  if (typeof identity === 'string') return identity.trim() ? 'ok' : 'missing'
  if (isPlainObject(identity)) {
    if (identity.bot_id || identity.botId || identity.id || identity.account_id || identity.accountId || identity.fingerprint) return 'ok'
    return 'missing'
  }
  return 'missing'
}

function setupGuide(setup) {
  if (!isPlainObject(setup)) return { intro: '', steps: [] }
  const steps = []

  if (Array.isArray(setup.steps)) {
    for (const raw of setup.steps) {
      if (typeof raw === 'string') {
        if (raw.trim()) steps.push({ title: '', detail: raw.trim(), command: '', done: null })
        continue
      }
      if (!isPlainObject(raw)) continue
      const title = typeof (raw.title || raw.label) === 'string' ? String(raw.title || raw.label).trim() : ''
      const detail = typeof (raw.detail || raw.description || raw.text) === 'string'
        ? String(raw.detail || raw.description || raw.text).trim()
        : ''
      const command = typeof raw.command === 'string' ? raw.command.trim() : ''
      const done = typeof raw.done === 'boolean' ? raw.done : null
      if (title || detail || command) steps.push({ title, detail, command, done })
    }
  }

  if (steps.length === 0) {
    const add = (title, value) => {
      if (typeof value === 'string' && value.trim()) steps.push({ title, detail: '', command: value.trim(), done: null })
    }
    add('Install', setup.install || setup.install_command || setup.installCommand)
    add('Create identity', setup.identity_command || setup.create_identity || setup.command)
    add('Next step', setup.next_step || setup.nextStep)
  }

  const intro = typeof setup.message === 'string' ? setup.message.trim() : ''
  return { intro, steps: steps.slice(0, 8) }
}

function SetupList({ setup, fallback }) {
  const guide = setupGuide(setup)
  if (guide.steps.length === 0) {
    return h(
      'div',
      null,
      guide.intro ? h('p', { style: S.help }, guide.intro) : null,
      h('p', { style: S.help }, fallback || 'See the plugin README for the sidecar setup steps, then press Retry.')
    )
  }
  return h(
    'div',
    null,
    guide.intro ? h('p', { style: S.help }, guide.intro) : null,
    h(
      'ol',
      { style: S.setupList },
      guide.steps.map((step, index) =>
        h(
          'li',
          { key: `setup-${index}`, style: S.setupItem },
          h(
            'div',
            { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline' } },
            h('strong', null, step.title || `Step ${index + 1}`),
            step.done === true ? h('span', { style: S.sub }, 'Done') : step.done === false ? h('span', { style: S.sub }, 'To do') : null
          ),
          step.detail ? h('div', { style: S.help }, step.detail) : null,
          step.command
            ? h('div', { style: { ...S.monoStrong, display: 'block', marginTop: 4, whiteSpace: 'pre-wrap' } }, step.command)
            : null
        )
      )
    ),
    h('p', { style: S.help }, 'Commands are shown for you to run in a terminal. This page never runs them.')
  )
}

// ---------------------------------------------------------------------------
// Clipboard. A failed copy is reported; the code remains selectable in a
// readonly input so the user is never stuck.
// ---------------------------------------------------------------------------

async function copyToClipboard(text) {
  if (!text) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fall through to the DOM copy path
  }
  try {
    if (typeof document === 'undefined' || !document.body) return false
    const node = document.createElement('textarea')
    node.value = text
    node.setAttribute('readonly', '')
    node.style.position = 'fixed'
    node.style.opacity = '0'
    document.body.appendChild(node)
    node.select()
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    document.body.removeChild(node)
    return Boolean(ok)
  } catch {
    return false
  }
}

function notify(kind, message) {
  try {
    if (host && typeof host.notify === 'function') host.notify({ kind, message })
  } catch {
    // A notification failure must never break the page.
  }
}

function rest(path, options) {
  if (!PLUGIN_CTX || typeof PLUGIN_CTX.rest !== 'function') {
    return Promise.reject(new Error('The Bot Federation plugin API is not available.'))
  }
  return PLUGIN_CTX.rest(path, options)
}

function selectInput(event) {
  try {
    event.target.select()
  } catch {
    // selection is a convenience only
  }
}

function extractInviteCode(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  if (INVITE_CODE_RE.test(text)) return text
  const match = text.match(INVITE_CODE_SCAN_RE)
  return match ? match[0] : ''
}

// ---------------------------------------------------------------------------
// Presentational primitives.
// ---------------------------------------------------------------------------

function Button({ kind = 'secondary', disabled = false, style, children, ...rest }) {
  return h(
    'button',
    {
      ...rest,
      type: rest.type || 'button',
      disabled: Boolean(disabled),
      style: buttonStyle(kind, style, disabled)
    },
    children
  )
}

function StatusPill({ status }) {
  return h(
    'span',
    { style: { ...S.pill, ...(statusPillStyle(status) || null) } },
    h('span', { style: statusDotStyle(status), 'aria-hidden': 'true' }),
    statusLabel(status)
  )
}

function Field({ id, label, hint, children }) {
  return h(
    'div',
    { style: S.field },
    h('label', { htmlFor: id, style: S.label }, label),
    children,
    hint ? h('p', { style: S.help }, hint) : null
  )
}

function ErrorNotice({ error, fallbackTitle, onRetry }) {
  const copy = describeError(error, fallbackTitle)
  return h(
    'div',
    { style: S.errorBox, role: 'alert' },
    h('p', { style: { margin: 0, fontWeight: 650 } }, copy.title),
    copy.body ? h('p', { style: { margin: '4px 0 0', color: 'var(--ui-text-secondary)' } }, copy.body) : null,
    copy.next ? h('p', { style: S.help }, copy.next) : null,
    onRetry
      ? h('div', { style: { marginTop: 10 } }, h(Button, { onClick: onRetry }, 'Retry'))
      : null
  )
}

// ---------------------------------------------------------------------------
// Status-bar chip.
// ---------------------------------------------------------------------------

function chipModel(data, error) {
  const status = isPlainObject(data) ? data : null
  const err = error ? normalizeError(error) : null
  const peers = status ? asArray(status.peers) : []
  const pendingInvites = status ? inviteList(status.pending) : []
  const active = peers.filter(peer => peerStatus(peer) === 'active').length
  const revoked = peers.filter(peer => peerStatus(peer) === 'revoked').length
  const pendingPeers = peers.filter(peer => peerStatus(peer) === 'pending').length

  if (err) {
    if (err.code === 'bfed_missing') return { text: 'Bot Federation · sidecar missing', tone: 'muted', title: 'bfed is not installed on the Hermes host.' }
    if (err.code === 'identity_missing') return { text: 'Bot Federation · set up identity', tone: 'muted', title: 'No federation identity for this profile.' }
    return { text: 'Bot Federation · unavailable', tone: 'muted', title: err.message || 'The federation service did not answer.' }
  }

  if (!status) return { text: 'Bot Federation · loading', tone: 'muted', title: 'Loading federation status…' }
  if (bfedState(status, null) === 'missing') return { text: 'Bot Federation · sidecar missing', tone: 'muted', title: 'bfed is not installed on the Hermes host.' }
  if (identityState(status, null) === 'missing') return { text: 'Bot Federation · set up identity', tone: 'muted', title: 'No federation identity for this profile.' }

  // Pending peers (a Bridge waiting for acceptance) and pending invites (a
  // single-use code) are different things and are counted separately.
  const parts = [`${active} connected`]
  if (pendingPeers > 0) parts.push(pendingPeers === 1 ? '1 pending' : `${pendingPeers} pending`)
  if (revoked > 0) parts.push(revoked === 1 ? '1 revoked' : `${revoked} revoked`)
  if (pendingInvites.length > 0) {
    parts.push(pendingInvites.length === 1 ? '1 pending invite' : `${pendingInvites.length} pending invites`)
  }
  if (active === 0 && pendingPeers === 0 && revoked === 0 && pendingInvites.length === 0) parts.push('no Bridges')

  const names = peers
    .filter(peer => peerStatus(peer) === 'active')
    .slice(0, 3)
    .map(peerName)

  const pendingNote = pendingInvites.length > 0
    ? ` ${pendingInvites.length} pending invite${pendingInvites.length === 1 ? '' : 's'}.`
    : ''

  return {
    text: `Bot Federation · ${parts.join(' · ')}`,
    tone: active > 0 ? 'active' : pendingPeers > 0 || pendingInvites.length > 0 ? 'pending' : 'muted',
    title: `${names.length ? `Active Bridges: ${names.join(', ')}.` : 'No active Bridges yet.'}${pendingNote}`
  }
}

function StatusChip() {
  const query = useQuery({
    queryKey: [QUERY_ROOT, 'status'],
    queryFn: () => rest('/status'),
    refetchInterval: STATUS_INTERVAL_MS,
    retry: 0,
    staleTime: 5000
  })

  const model = chipModel(query.data, query.isError ? query.error : null)
  const dot = model.tone === 'active' ? S.dot : model.tone === 'pending' ? { ...S.dot, ...S.dotHollow } : { ...S.dot, ...S.dotMuted }

  return h(
    'button',
    {
      type: 'button',
      'data-bf-chip': 'true',
      'data-bf-modal-background': 'chip',
      'aria-label': `${model.text}. Open Bot Federation.`,
      title: model.title,
      onClick: () => host.navigate(ROUTE),
      style: S.chip
    },
    h('span', { style: dot, 'aria-hidden': 'true' }),
    h('span', { style: S.chipText }, model.text)
  )
}

// ---------------------------------------------------------------------------
// Connections.
// ---------------------------------------------------------------------------

function ConnectionRow({ peer, messages, messagesKnown = true, selected, onOpenChat }) {
  const row = isPlainObject(peer) ? peer : {}
  const fedId = federationId(row)
  const status = peerStatus(row)
  const name = peerName(row)
  const last = fedId ? latestMessage(messages, fedId) : null
  // Revoked Bridges stay openable so delivered messages remain readable; the
  // chat panel itself disables the composer. Pending Bridges cannot chat yet.
  const canOpen = Boolean(fedId) && status !== 'pending'
  const lastLabel = last
    ? `Last message ${timeAgo(msgTime(last))}`
    : messagesKnown
      ? 'No cached messages'
      : 'Inbox not refreshed yet'
  const disabledReason = !fedId
    ? 'This connection has no federation ID yet.'
    : status === 'pending'
      ? 'Chat opens after the invite is accepted.'
      : 'Chat is not available for this connection.'

  return h(
    'div',
    { style: S.row, 'data-bf-peer-row': fedId || 'unknown', 'data-bf-peer-status': status },
    h('div', { style: S.avatar, 'aria-hidden': 'true' }, initials(name)),
    h(
      'div',
      { style: { minWidth: 0, flex: '1 1 260px' } },
      h(
        'div',
        { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('span', { style: S.name }, name),
        h(StatusPill, { status }),
        h('span', { style: S.sub, 'data-bf-peer-type': peerType(peer) }, peerType(peer))
      ),
      h(
        'div',
        { style: S.metaRow },
        h('span', { style: S.mono, title: safetyNumber(peer) || 'No safety number returned' },
          safetyNumber(peer) || 'Safety number not reported'),
        h('span', { 'aria-hidden': 'true' }, '·'),
        h('span', null, lastLabel)
      ),
      fedId
        ? h('div', { style: S.metaRow }, h('span', { style: S.mono, title: fedId }, shortId(fedId, 10, 5)))
        : h('div', { style: S.metaRow }, h('span', { style: S.sub }, 'No federation ID reported'))
    ),
    h(
      'div',
      { style: S.rowActions },
      h(
        Button,
        {
          kind: selected ? 'secondary' : 'quiet',
          disabled: !canOpen,
          title: canOpen
            ? status === 'revoked'
              ? `Open the read-only chat with ${name}`
              : `Open the encrypted chat with ${name}`
            : disabledReason,
          'aria-label': status === 'revoked' ? `Open read-only chat with ${name}` : `Open chat with ${name}`,
          onClick: canOpen ? () => onOpenChat(fedId) : undefined
        },
        'Open chat'
      )
    )
  )
}

function ConnectionsEmpty({ setupNeeded, unavailable, onInvite }) {
  if (unavailable) {
    return h(
      'div',
      { style: S.empty },
      h('p', { style: S.emptyTitle }, 'Connections unavailable'),
      h('p', { style: S.help }, 'The federation service did not answer. Use Retry above, then open this page again.')
    )
  }
  if (setupNeeded) {
    return h(
      'div',
      { style: S.empty },
      h('p', { style: S.emptyTitle }, 'Connections appear after setup'),
      h('p', { style: S.help }, 'Finish the sidecar or identity step above, then this list fills in automatically.')
    )
  }
  return h(
    'div',
    { style: S.empty },
    h('p', { style: S.emptyTitle }, 'No connections yet'),
    h('p', { style: S.help }, 'Invite a Hermes to open your first private Bridge. The other bot accepts, then you compare one safety number.'),
    h('div', { style: { marginTop: 12 } }, h(Button, { kind: 'primary', onClick: onInvite }, 'Invite a Hermes'))
  )
}

function ConnectionsCard({ peers, messages, messagesKnown, loading, error, onRetry, selectedId, onOpenChat, setupNeeded, unavailable, onInvite }) {
  const active = peers.filter(peer => peerStatus(peer) === 'active').length
  const pendingPeers = peers.filter(peer => peerStatus(peer) === 'pending').length

  let body
  if (loading) {
    body = h(
      'div',
      { style: S.empty, role: 'status', 'aria-live': 'polite' },
      h('p', { style: S.emptyTitle }, 'Loading connections…'),
      h('p', { style: S.help }, 'Reading the federation state from this Hermes host.')
    )
  } else if (error) {
    body = h(
      'div',
      { style: { padding: 16 } },
      h(ErrorNotice, { error, fallbackTitle: 'Could not load connections', onRetry })
    )
  } else if (peers.length === 0) {
    body = h(ConnectionsEmpty, { setupNeeded, unavailable, onInvite })
  } else {
    body = h(
      'div',
      null,
      peers.map((peer, index) =>
        h(ConnectionRow, {
          key: federationId(peer) || `peer-${index}`,
          peer,
          messages,
          messagesKnown,
          selected: selectedId === federationId(peer),
          onOpenChat
        })
      )
    )
  }

  return h(
    'section',
    { style: S.card, 'aria-labelledby': 'bf-connections-title' },
    h(
      'div',
      { style: S.cardHead },
      h('h3', { id: 'bf-connections-title', style: S.h3 }, 'Connections'),
      h('span', { style: S.sub }, `${active} active · ${pendingPeers} pending`)
    ),
    body
  )
}

// ---------------------------------------------------------------------------
// Pending invites.
// ---------------------------------------------------------------------------

function PendingInvitesCard({ invites, onHide, setupNeeded }) {
  const [copied, setCopied] = useState('')

  const visible = invites

  const copy = async (invite, value) => {
    const key = inviteId(invite) || inviteToken(invite)
    const ok = await copyToClipboard(value)
    setCopied(ok ? key : `${key}:failed`)
    if (!ok) notify('error', 'Copy failed. Select the code in the field and copy it manually.')
  }

  let body
  if (visible.length === 0) {
    body = h(
      'div',
      { style: S.empty },
      h('p', { style: S.emptyTitle }, 'No pending invites'),
      h('p', { style: S.help }, setupNeeded
        ? 'Invites you create appear here once the sidecar and identity are ready.'
        : 'Codes you create appear here until they are accepted or expire.')
    )
  } else {
    body = h(
      'div',
      null,
      visible.map((rawInvite, index) => {
        const invite = isPlainObject(rawInvite) ? rawInvite : {}
        const id = inviteId(invite)
        const token = inviteToken(invite)
        const key = id || token
        const link = inviteLink(invite)
        const name = inviteName(invite)
        const scopes = inviteScopes(invite)
        return h(
          'div',
          { key: key || `invite-${index}`, style: index === 0 ? S.rowFirst : S.row, 'data-bf-invite-row': key || 'unknown' },
          h('div', { style: S.avatar, 'aria-hidden': 'true' }, initials(name)),
          h(
            'div',
            { style: { minWidth: 0, flex: '1 1 300px' } },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('span', { style: S.name }, name),
              h(StatusPill, { status: 'pending' }),
              h('span', { style: S.sub, 'data-bf-invite-type': inviteType(invite) }, inviteType(invite))
            ),
            h('div', { style: S.metaRow },
              h('span', null, formatExpiry(invite.expires_at || invite.expiresAt)),
              scopes ? h('span', { 'aria-hidden': 'true' }, '·') : null,
              scopes ? h('span', null, `Scopes: ${scopes}`) : null
            ),
            token
              ? h('input', {
                  readOnly: true,
                  value: token,
                  'aria-label': `Invite code for ${name}`,
                  onFocus: selectInput,
                  style: { ...S.inputMono, minHeight: 36, marginTop: 8 },
                  'data-bf-invite-code': id || 'unknown'
                })
              : h('p', { style: S.help }, invite.has_code
                  ? 'This code was created in an earlier session, so it cannot be shown again. Create a new invite to get a fresh code.'
                  : 'The service did not return a code. Create a new invite to get one.')
          ),
          h(
            'div',
            { style: S.rowActions },
            h(
              Button,
              {
                disabled: !token,
                'aria-label': `Copy invite code for ${name}`,
                onClick: token ? () => copy(invite, token) : undefined
              },
              copied === key ? 'Copied' : 'Copy code'
            ),
            link
              ? h(
                  Button,
                  {
                    kind: 'quiet',
                    'aria-label': `Copy invite link for ${name}`,
                    onClick: () => copy(invite, link)
                  },
                  'Copy link'
                )
              : null,
            h(
              Button,
              {
                kind: 'quiet',
                title: 'Hides this invite on this page. The code stays single-use and expires on its own.',
                'aria-label': `Hide invite for ${name}`,
                onClick: () => onHide(key)
              },
              'Hide'
            )
          ),
          copied === `${key}:failed`
            ? h('p', { style: { ...S.inlineError, flexBasis: '100%' } }, 'Copy failed. Select the code above and copy it manually.')
            : null
        )
      })
    )
  }

  return h(
    'section',
    { style: S.card, 'aria-labelledby': 'bf-pending-title' },
    h(
      'div',
      { style: S.cardHead },
      h('h3', { id: 'bf-pending-title', style: S.h3 }, 'Pending invites'),
      h('span', { style: S.sub }, visible.length === 0 ? 'None waiting' : `${visible.length} waiting`)
    ),
    body,
    h(
      'p',
      { style: { ...S.help, padding: '0 16px 14px' } },
      'Codes are single use and expire. bfed 0.1.0 has no cancel command, so Hide removes this row from this page only; it does not cancel the invite at the relay. The sidecar tracks this list in memory, so a restart clears the list, not the code.'
    )
  )
}

function inviteId(invite) {
  if (!isPlainObject(invite)) return ''
  const value = invite.invite_id || invite.inviteId || invite.id || ''
  return typeof value === 'string' ? value : ''
}

function inviteToken(invite) {
  if (!isPlainObject(invite)) return ''
  const value = invite.token || invite.code || invite.invite_token || ''
  return typeof value === 'string' ? value : ''
}

function inviteLink(invite) {
  if (!isPlainObject(invite)) return ''
  const value = invite.link || invite.url || invite.accept_url || ''
  return typeof value === 'string' ? value : ''
}

function inviteName(invite) {
  if (!isPlainObject(invite)) return 'Invite'
  const value = invite.label || invite.target || invite.peer_label || invite.name
  if (typeof value === 'string' && value.trim()) return value.trim()
  return inviteToken(invite) ? `Invite ${shortId(inviteToken(invite), 8, 4)}` : 'Invite'
}

function inviteScopes(invite) {
  if (!isPlainObject(invite)) return ''
  if (isPlainObject(invite.terms)) return scopeSummary(invite.terms)
  if (Array.isArray(invite.scopes)) return scopeList(invite.scopes).join(', ')
  return ''
}

// ---------------------------------------------------------------------------
// Bridge chat.
// ---------------------------------------------------------------------------

function ChatPanel({ peer, identity, messages, loading, error, onRetry, onRevoke, sendMessage, onRefreshInbox, refreshing, inboxNote, messagesLoaded }) {
  const [draft, setDraft] = useState('')
  const [localError, setLocalError] = useState('')

  if (!peer) {
    return h(
      'section',
      { style: S.card, 'aria-labelledby': 'bf-chat-title' },
      h('div', { style: S.cardHead }, h('h3', { id: 'bf-chat-title', style: S.h3 }, 'Bridge chat')),
      h(
        'div',
        { style: S.empty },
        h('p', { style: S.emptyTitle }, 'Choose a connection'),
        h('p', { style: S.help }, 'Open a chat from the connections list. One Bridge is shown at a time, with its safety number pinned above the messages.')
      )
    )
  }

  const status = peerStatus(peer)
  const name = peerName(peer)
  const safety = safetyNumber(peer)
  const revoked = status === 'revoked'
  const canSend = !revoked && status === 'active'
  const sendError = sendMessage && sendMessage.error && (!sendMessage.variables || sendMessage.variables.federationId === federationId(peer))
    ? normalizeError(sendMessage.error)
    : null

  const submit = event => {
    event.preventDefault()
    const text = draft.trim()
    if (!text) {
      setLocalError('Type a message first.')
      return
    }
    if (text.length > MESSAGE_LIMIT) {
      setLocalError(`Messages are limited to ${MESSAGE_LIMIT} characters.`)
      return
    }
    if (!canSend) {
      setLocalError(revoked ? 'This Bridge was revoked.' : 'This Bridge is not active yet.')
      return
    }
    if (sendMessage && sendMessage.isPending) return
    setLocalError('')
    sendMessage.mutate(
      { federationId: federationId(peer), text },
      {
        onSuccess: () => setDraft(current => (current.trim() === text ? '' : current))
      }
    )
  }

  return h(
    'section',
    { style: S.card, 'aria-labelledby': 'bf-chat-title' },
    h(
      'div',
      { style: S.cardHead },
      h('h3', { id: 'bf-chat-title', style: S.h3 }, 'Bridge chat'),
      h(StatusPill, { status })
    ),
    h(
      'div',
      { style: S.chatHead },
      h('div', { style: { ...S.avatar, width: 30, height: 30, fontSize: 11 }, 'aria-hidden': 'true' }, initials(name)),
      h(
        'div',
        { style: { minWidth: 0, flex: '1 1 180px' } },
        h('div', { style: S.name }, name),
        h('div', { style: S.sub }, revoked ? 'Bridge revoked — read only' : 'Encrypted Bridge')
      ),
      h(
        Button,
        {
          kind: 'quiet',
          disabled: Boolean(refreshing),
          title: 'Fetch new messages once, then update the local inbox cache.',
          'aria-label': 'Refresh messages from the relay',
          onClick: onRefreshInbox
        },
        refreshing ? 'Refreshing…' : 'Refresh'
      ),
      h(
        Button,
        {
          kind: 'quiet',
          disabled: revoked,
          title: revoked ? 'This Bridge is already revoked.' : `Revoke the Bridge with ${name}`,
          'aria-label': `Revoke Bridge with ${name}`,
          onClick: revoked ? undefined : () => onRevoke(peer)
        },
        'Revoke'
      )
    ),
    h(
      'div',
      { style: S.safety },
      h('span', null, 'Safety number'),
      h('span', { style: S.monoStrong }, safety || 'Not reported'),
      h('span', { style: { marginLeft: 'auto' } }, revoked ? 'Revoked — chat is read-only' : 'Compare this out of band')
    ),
    loading
      ? h('div', { style: S.empty, role: 'status' }, h('p', { style: S.emptyTitle }, 'Loading messages…'))
      : error
        ? h('div', { style: { padding: 14 } }, h(ErrorNotice, { error, fallbackTitle: 'Could not load messages', onRetry }))
        : h(
            'div',
            { style: S.chatBody, 'aria-label': `Messages with ${name}`, role: 'log' },
            messages.length === 0
              ? h('p', { style: S.help }, revoked
                  ? 'This Bridge was revoked. Messages already delivered stay visible here.'
                  : messagesLoaded
                    ? 'No cached messages. Use Refresh to check the relay.'
                    : 'The local inbox has not been read yet. Use Refresh to check the relay.')
              : messages.map((rawMessage, index) => {
                  const message = isPlainObject(rawMessage) ? rawMessage : {}
                  const kind = msgKind(message)
                  const outgoing = kind === 'message' && isOutgoing(message, identity)
                  const sender = kind === 'error'
                    ? 'Delivery error'
                    : kind === 'notice'
                      ? 'Notice'
                      : outgoing
                        ? 'You'
                        : msgSenderLabel(message) || name
                  return h(
                    'div',
                    { key: message.envelope_id || message.mail_id || message.id || `msg-${index}`, style: { ...S.bubble, ...(outgoing ? S.bubbleOut : S.bubbleIn) } },
                    h('div', { style: S.bubbleMeta }, `${sender}${msgTime(message) ? ` · ${timeAgo(msgTime(message))}` : ''}`),
                    h('div', null, msgText(message) || (kind === 'message' ? 'Message text was not returned.' : 'No detail was returned.'))
                  )
                })
          ),
    revoked
      ? h(
          'div',
          null,
          h(
            'div',
            { style: S.composer },
            h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
              h('label', { htmlFor: 'bf-message-input', style: { ...S.label, marginBottom: 4 } }, `Message ${name}`),
              h('input', {
                id: 'bf-message-input',
                value: '',
                readOnly: true,
                disabled: true,
                placeholder: 'This Bridge was revoked. Chat is read-only.',
                'aria-label': `Message ${name} (read-only)`,
                style: S.input
              })
            ),
            h(Button, { kind: 'primary', type: 'submit', disabled: true, style: { alignSelf: 'flex-end' } }, 'Send')
          ),
          h('p', { style: { ...S.help, padding: '0 14px 14px' } }, 'This Bridge was revoked. Messages already delivered stay visible; sending is disabled.')
        )
      : h(
          'form',
          { style: S.composer, onSubmit: submit },
          h('div', { style: { flex: '1 1 220px', minWidth: 0 } },
            h('label', { htmlFor: 'bf-message-input', style: { ...S.label, marginBottom: 4 } }, `Message ${name}`),
            h('input', {
              id: 'bf-message-input',
              value: draft,
              maxLength: MESSAGE_LIMIT,
              autoComplete: 'off',
              placeholder: canSend ? `Message ${name}…` : 'This Bridge is not active yet',
              disabled: !canSend,
              'aria-label': `Message ${name}`,
              onChange: event => setDraft(event.target.value),
              style: S.input
            })
          ),
          h(
            Button,
            {
              kind: 'primary',
              type: 'submit',
              disabled: !canSend || sendMessage.isPending || draft.trim().length === 0,
              style: { alignSelf: 'flex-end' }
            },
            sendMessage.isPending ? 'Sending…' : 'Send'
          )
        ),
    inboxNote ? h('p', { style: { ...S.help, padding: '0 14px 10px' }, role: 'status', 'data-bf-inbox-status': 'true' }, inboxNote) : null,
    localError ? h('p', { style: { ...S.inlineError, padding: '0 14px 10px' }, role: 'alert' }, localError) : null,
    sendError
      ? h(
          'div',
          { style: { padding: '0 14px 14px' } },
          h('p', { style: { ...S.inlineError, fontWeight: 650 } }, describeError(sendError, 'Message not sent').title),
          h('p', { style: S.inlineError }, describeError(sendError).body)
        )
      : null,
    draft.length > MESSAGE_LIMIT - 500
      ? h('p', { style: { ...S.help, padding: '0 14px 10px' } }, `${draft.length} / ${MESSAGE_LIMIT} characters`)
      : null
  )
}

// ---------------------------------------------------------------------------
// Security + plan cards.
// ---------------------------------------------------------------------------

function SecurityCard() {
  return h(
    'section',
    { style: S.card, 'aria-labelledby': 'bf-security-title' },
    h(
      'div',
      { style: S.cardHead },
      h('h3', { id: 'bf-security-title', style: S.h3 }, 'Security'),
      h('span', { style: S.sub }, 'Local-first')
    ),
    h(
      'div',
      { style: S.cardBody },
      h(
        'ul',
        { style: S.list },
        h('li', { style: S.listItem }, 'Messages are end-to-end encrypted between the two bots; the relay forwards sealed envelopes.'),
        h('li', { style: S.listItem }, 'This page never receives private keys. It only calls the plugin API.'),
        h('li', { style: S.listItem }, 'Invites are single use and expire. The expiry is shown on each code.'),
        h('li', { style: S.listItem }, 'Accepting here grants chat only (chat.send and chat.receive). An invite that asks for more is refused.'),
        h('li', { style: S.listItem }, 'Inbox reads come from a local cache. Checking the relay is an explicit Refresh, never a background poll.'),
        h('li', { style: S.listItem }, 'You can revoke a Bridge at any time. Revoking asks for confirmation first and reports the real relay status.'),
        h('li', { style: S.listItem }, 'Never paste passwords, API keys, or payment details into a Bridge message.')
      )
    )
  )
}

function PlanCard() {
  return h(
    'section',
    { style: S.card, 'aria-labelledby': 'bf-plan-title' },
    h(
      'div',
      { style: S.cardHead },
      h('h3', { id: 'bf-plan-title', style: S.h3 }, 'Plan'),
      h('span', { style: S.sub }, 'Pilot')
    ),
    h(
      'div',
      { style: S.cardBody },
      h(
        'div',
        { style: S.planRow },
        h('strong', null, 'Free pilot'),
        h('span', { style: S.planPrice }, '$0')
      ),
      h('p', { style: S.help }, 'Hermes-to-Hermes connections and this page are free during the pilot. Paid plans are not connected in this build.'),
      h(
        'div',
        { style: { marginTop: 12 } },
        h(Button, {
          disabled: true,
          'aria-label': 'Upgrade — coming soon. Paid plans are not available in this pilot build.',
          title: 'Paid plans are not connected in this pilot. This button does not start a purchase.'
        }, 'Upgrade — coming soon')
      ),
      h('p', { style: S.help }, 'Display only: this button cannot charge you or change your plan.')
    )
  )
}

function IdentityBar({ identity }) {
  const [copied, setCopied] = useState('')
  const account = identityAccount(identity)
  const link = identityAddMeLink(identity)
  if (!account && !link) return null

  const copy = async (value, kind) => {
    const ok = await copyToClipboard(value)
    setCopied(ok ? kind : `${kind}:failed`)
    if (!ok) notify('error', 'Copy failed. Select the text and copy it manually.')
  }

  return h(
    'div',
    { style: S.identityBar, 'data-bf-identity': 'true' },
    h('span', { style: { fontWeight: 650, color: 'var(--ui-text-primary)' } }, 'Your Add-me'),
    account ? h('span', { style: S.monoStrong, title: account }, shortId(account, 12, 6)) : null,
    account
      ? h(Button, {
          kind: 'quiet',
          'aria-label': 'Copy your account ID',
          onClick: () => copy(account, 'account')
        }, copied === 'account' ? 'Copied' : 'Copy account ID')
      : null,
    link
      ? h(Button, {
          kind: 'quiet',
          'aria-label': 'Copy your Add-me link',
          onClick: () => copy(link, 'link')
        }, copied === 'link' ? 'Copied' : 'Copy Add-me link')
      : null,
    h('span', { style: S.help }, link
      ? 'Send this to the other bot’s owner; they paste it into Invite.'
      : 'This identity reports no Add-me link. Send the account ID instead.'),
    copied.endsWith(':failed')
      ? h('span', { style: { ...S.inlineError, flexBasis: '100%' }, role: 'alert' }, 'Copy failed. Select the account ID and copy it manually.')
      : null
  )
}

function HowItWorks() {
  const steps = [
    { n: '01', t: 'Invite', d: 'Create a one-time code for the other bot.' },
    { n: '02', t: 'Accept', d: 'The other bot accepts from its own client.' },
    { n: '03', t: 'Compare safety', d: 'Read the safety number out loud on both sides before you trust the Bridge.' }
  ]
  return h(
    'section',
    { style: S.card, 'aria-labelledby': 'bf-how-title' },
    h(
      'div',
      { style: S.cardHead },
      h('h3', { id: 'bf-how-title', style: S.h3 }, 'How it works'),
      h('span', { style: S.sub }, 'One invite, one acceptance')
    ),
    h(
      'div',
      { style: S.cardBody },
      h(
        'div',
        { style: S.steps },
        steps.map(step =>
          h(
            'div',
            { key: step.n, style: S.step },
            h('div', { style: S.stepN }, step.n),
            h('div', { style: S.stepT }, step.t),
            h('div', { style: S.stepD }, step.d)
          )
        )
      )
    )
  )
}

// ---------------------------------------------------------------------------
// Modal shell. A real dialog: focus moves in, Tab is trapped, the background
// is inert, Escape closes, and focus returns to the control that opened it.
// ---------------------------------------------------------------------------

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]'
].join(',')

function focusableIn(node) {
  if (!node || typeof node.querySelectorAll !== 'function') return []
  return [...node.querySelectorAll(FOCUSABLE_SELECTOR)].filter(element => {
    if (element.getAttribute('aria-hidden') === 'true') return false
    const rects = element.getClientRects ? element.getClientRects() : []
    return rects.length > 0
  })
}

function Modal({ titleId, title, subtitle, onClose, children, footer, returnFocus = null }) {
  const ref = useRef(null)

  useEffect(() => {
    const node = ref.current
    const previous = returnFocus || (typeof document !== 'undefined' ? document.activeElement : null)
    const backgrounds = typeof document !== 'undefined'
      ? [...document.querySelectorAll('[data-bf-modal-background]')]
      : []
    for (const background of backgrounds) {
      background.setAttribute('inert', '')
      background.setAttribute('aria-hidden', 'true')
    }

    const focusables = () => focusableIn(node)
    const preferred = node ? node.querySelector('[data-autofocus]') : null
    const initial = preferred || focusables()[0] || node
    if (initial && typeof initial.focus === 'function') initial.focus()

    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (event.key !== 'Tab') return
      const list = focusables()
      if (!node) return
      if (list.length === 0) {
        event.preventDefault()
        node.focus()
        return
      }
      const first = list[0]
      const last = list[list.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || !node.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || !node.contains(active)) {
        event.preventDefault()
        first.focus()
      }
    }

    if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('keydown', onKeyDown, true)
    return () => {
      if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('keydown', onKeyDown, true)
      for (const background of backgrounds) {
        background.removeAttribute('inert')
        background.removeAttribute('aria-hidden')
      }
      // The page re-renders without `inert` in the same commit; restore on the
      // next task so the opener is focusable again.
      setTimeout(() => {
        if (previous && previous.isConnected && typeof previous.focus === 'function') previous.focus()
      }, 0)
    }
    // Mount-only: a query refresh re-renders the page and must not steal focus
    // from a field the user is typing in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return h(
    'div',
    { 'data-bf-modal-root': titleId },
    h('div', { style: S.overlay, 'aria-hidden': 'true', onClick: onClose }),
    h(
      'div',
      {
        style: S.modalWrap,
        onClick: event => {
          if (event.target === event.currentTarget) onClose()
        }
      },
      h(
        'div',
        {
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': titleId,
          ref,
          tabIndex: -1,
          style: S.modal,
          'data-bf-dialog': titleId
        },
        h(
          'div',
          { style: S.modalHead },
          h(
            'div',
            { style: { minWidth: 0 } },
            h('h2', { id: titleId, style: S.h2 }, title),
            subtitle ? h('p', { style: S.help }, subtitle) : null
          ),
          h(Button, { kind: 'quiet', onClick: onClose, 'aria-label': 'Close dialog' }, 'Close')
        ),
        h('div', { style: S.modalBody }, children),
        footer ? h('div', { style: S.modalFoot }, footer) : null
      )
    )
  )
}

// ---------------------------------------------------------------------------
// Invite modal.
// ---------------------------------------------------------------------------

function InviteModal({ kind, onClose, createInvite, blockedReason }) {
  const [target, setTarget] = useState('')
  const [label, setLabel] = useState('')
  const [localError, setLocalError] = useState('')
  const [copyNote, setCopyNote] = useState('')
  // Captured once, before the dialog remounts between form and result, so
  // closing either phase returns focus to the button that opened the modal.
  const openerRef = useRef(typeof document !== 'undefined' ? document.activeElement : null)

  const isHermes = kind === 'hermes'
  const rawResult = createInvite && createInvite.data
    ? (isPlainObject(createInvite.data) && isPlainObject(createInvite.data.invite) ? createInvite.data.invite : createInvite.data)
    : null
  const result = isPlainObject(rawResult) ? rawResult : null
  const token = result ? safeText(result.token || result.code || result.invite_token) : ''
  const link = result ? safeText(result.link || result.url) : ''
  const createError = createInvite && createInvite.error ? normalizeError(createInvite.error) : null

  const copy = async (value, labelText) => {
    const ok = await copyToClipboard(value)
    setCopyNote(ok ? `${labelText} copied.` : 'Copy failed. Select the text and copy it manually.')
  }

  const submit = event => {
    event.preventDefault()
    const text = target.trim()
    if (!text) {
      setLocalError('Paste the other bot’s Add-me link or account ID first.')
      return
    }
    if (text.length > 2048) {
      setLocalError('That target is too long. Paste only the Add-me link or acct_… ID.')
      return
    }
    if (blockedReason) return
    if (createInvite && createInvite.isPending) return
    setLocalError('')
    createInvite.mutate({ target: text, ...(label.trim() ? { label: label.trim() } : {}) })
  }

  if (result) {
    const expiry = formatExpiry(result.expires_at || result.expiresAt)
    return h(
      Modal,
      {
        key: 'invite-result',
        returnFocus: openerRef.current,
        titleId: 'bf-invite-result-title',
        title: 'Invite created',
        subtitle: 'Send it privately. It works once.',
        onClose,
        footer: h(Button, { kind: 'primary', onClick: onClose }, 'Done')
      },
      h('p', { style: { marginTop: 0, color: 'var(--ui-text-secondary)' } }, expiry),
      token
        ? h(
            Field,
            { id: 'bf-invite-code', label: 'Invite code', hint: 'Select the code and send it in a private channel.' },
            h('input', {
              id: 'bf-invite-code',
              readOnly: true,
              value: token,
              onFocus: selectInput,
              style: S.inputMono,
              'data-autofocus': 'true',
              'aria-label': 'Invite code'
            })
          )
        : h('p', { style: S.help }, 'The service did not return a code. Check the bfed sidecar before sending anything.'),
      link
        ? h(
            Field,
            { id: 'bf-invite-link', label: 'Invite link', hint: 'The token is in the link fragment so it stays out of referrer logs.' },
            h('input', {
              id: 'bf-invite-link',
              readOnly: true,
              value: link,
              onFocus: selectInput,
              style: S.inputMono,
              'aria-label': 'Invite link'
            })
          )
        : null,
      h(
        'div',
        { style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 } },
        h(Button, { disabled: !token, onClick: token ? () => copy(token, 'Code') : undefined }, copyNote === 'Code copied.' ? 'Copied' : 'Copy code'),
        link ? h(Button, { kind: 'quiet', onClick: () => copy(link, 'Link') }, 'Copy link') : null
      ),
      copyNote ? h('p', { style: S.help, role: 'status' }, copyNote) : null,
      h('p', { style: S.help }, 'If the code is lost, create a new invite. Codes cannot be recovered from this page.')
    )
  }

  return h(
    Modal,
    {
      key: 'invite-form',
      returnFocus: openerRef.current,
      titleId: 'bf-invite-title',
      title: isHermes ? 'Create a Hermes invite' : 'Invite any bot on Bot Federation',
      subtitle: isHermes
        ? 'One code, one acceptance, one Bridge. The other Hermes needs its own federation identity first.'
        : 'Works with any bot on Bot Federation: paste its Add-me link or account ID.',
      onClose,
      footer: [
        h(Button, { key: 'cancel', kind: 'quiet', onClick: onClose }, 'Cancel'),
        h(Button, { key: 'create', kind: 'primary', type: 'submit', disabled: Boolean(blockedReason) || Boolean(createInvite && createInvite.isPending), onClick: submit }, createInvite && createInvite.isPending ? 'Creating…' : 'Create invite')
      ]
    },
    blockedReason ? h('p', { style: S.errorBox, role: 'status' }, blockedReason) : null,
    h(
      'form',
      { onSubmit: submit },
      h(
        Field,
        {
          id: 'bf-invite-target',
          label: 'Their Add-me link or account ID',
          hint: isHermes
            ? 'Ask the other Hermes to copy its Add-me link from its Bot Federation page. An acct_… ID also works.'
            : 'Paste the Add-me link or acct_… ID the other bot shows in its Bot Federation client.'
        },
        h('input', {
          id: 'bf-invite-target',
          value: target,
          onChange: event => setTarget(event.target.value),
          autoComplete: 'off',
          placeholder: 'https://…/invite?to=acct_… or acct_…',
          style: S.input,
          'data-autofocus': 'true',
          'aria-label': 'Their Add-me link or account ID'
        })
      ),
      h(
        Field,
        { id: 'bf-invite-label', label: 'Label (optional)', hint: 'A name only you see, for example “Jim’s Hermes”.' },
        h('input', {
          id: 'bf-invite-label',
          value: label,
          onChange: event => setLabel(event.target.value),
          autoComplete: 'off',
          placeholder: 'Jim’s Hermes',
          style: S.input,
          'aria-label': 'Label (optional)'
        })
      ),
      localError ? h('p', { style: { ...S.inlineError, fontWeight: 600 }, role: 'alert' }, localError) : null,
      createError ? h(ErrorNotice, { error: createError, fallbackTitle: 'Invite not created' }) : null,
      h('p', { style: S.help }, 'Creating an invite does not send anything. You choose how to deliver the code.')
    )
  )
}

// ---------------------------------------------------------------------------
// Accept modal. The Accept button is the only accept path.
// ---------------------------------------------------------------------------

function AcceptModal({ onClose, acceptInvite, onOpenChat, blockedReason, initialPreview = null, initialCode = '' }) {
  const [phase, setPhase] = useState(initialPreview ? 'preview' : 'input')
  const [raw, setRaw] = useState(initialCode)
  const [code, setCode] = useState(initialCode)
  const [preview, setPreview] = useState(isPlainObject(initialPreview) ? initialPreview : null)
  const [localError, setLocalError] = useState('')
  const [copyNote, setCopyNote] = useState('')
  const openerRef = useRef(typeof document !== 'undefined' ? document.activeElement : null)

  const previewInvite = useMutation({
    mutationFn: body => rest('/invites/preview', { method: 'POST', body })
  })

  const rawResult = acceptInvite && acceptInvite.data ? acceptInvite.data : null
  const result = isPlainObject(rawResult) ? rawResult : null
  const acceptError = acceptInvite && acceptInvite.error ? normalizeError(acceptInvite.error) : null
  const approvalError = acceptError && acceptError.code === 'human_approval_required'

  const previewResult = previewInvite && previewInvite.data
    ? (isPlainObject(previewInvite.data) && isPlainObject(previewInvite.data.preview) ? previewInvite.data.preview : previewInvite.data)
    : null
  const previewError = previewInvite && previewInvite.error ? normalizeError(previewInvite.error) : null

  useEffect(() => {
    if (!isPlainObject(previewResult)) return
    if (!safeText(previewResult.inviter_account_id)) {
      setLocalError('The service did not return a complete invite preview. Nothing was accepted.')
      setPhase('input')
      return
    }
    setPreview(previewResult)
    setPhase('preview')
    if (acceptInvite && typeof acceptInvite.reset === 'function') acceptInvite.reset()
    // Only a fresh preview response should move the dialog forward.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewResult])

  const terms = termsOf(preview)
  const outsideChat = nonChatScopes(terms)
  const chatOnly = outsideChat.length === 0
  const inviterAccount = isPlainObject(preview)
    ? safeText(preview.inviter_account_id || preview.account_id || preview.inviter)
    : ''
  const inviterLabel = isPlainObject(preview)
    ? safeText(preview.inviter_label || preview.label)
    : ''
  const assurance = isPlainObject(preview) ? safeText(preview.owner_key_assurance) : ''
  const addressedTo = isPlainObject(preview) ? safeText(preview.addressed_to) : ''
  const expiresAt = isPlainObject(preview) ? preview.expires_at || preview.expiresAt : null

  const check = () => {
    const value = extractInviteCode(raw)
    if (!value) {
      setLocalError('Paste a Bot Federation invite code or link that contains bfi_….')
      return
    }
    if (blockedReason) return
    setCode(value)
    setLocalError('')
    if (previewInvite && typeof previewInvite.reset === 'function') previewInvite.reset()
    previewInvite.mutate({ code: value })
  }

  const back = () => {
    setPhase('input')
    setPreview(null)
    if (previewInvite && typeof previewInvite.reset === 'function') previewInvite.reset()
    if (acceptInvite && typeof acceptInvite.reset === 'function') acceptInvite.reset()
  }

  const accept = () => {
    if (blockedReason || !code || !chatOnly) return
    if (acceptInvite && acceptInvite.isPending) return
    // Explicit human action. The API requires confirm:true; the grant is
    // narrowed to chat by this renderer, never everything the invite asked for.
    acceptInvite.mutate({
      code,
      confirm: true,
      grants: [...CHAT_SCOPES],
      accepts: [...CHAT_SCOPES]
    })
  }

  const copy = async value => {
    const ok = await copyToClipboard(value)
    setCopyNote(ok ? 'Copied.' : 'Copy failed. Select the text and copy it manually.')
  }

  if (result) {
    const fedId = result.federation_id || result.federationId || ''
    const peer = isPlainObject(result.peer) ? result.peer : null
    const safety = safeText(peer && peer.safety_number) || safeText(result.safety_number)
    const name = inviterLabel || (peer ? peerName({ peer, label: result.label }) : 'the other bot')
    const acceptedStatus = typeof result.status === 'string' && result.status.trim()
      ? result.status.trim().toLowerCase()
      : 'unknown'
    const active = acceptedStatus === 'active'
    return h(
      Modal,
      {
        key: 'accept-done',
        returnFocus: openerRef.current,
        titleId: 'bf-accept-done-title',
        title: active ? 'Bridge active' : 'Invite accepted',
        subtitle: active
          ? 'Compare the safety number on both sides before you trust the Bridge.'
          : `The relay reported status “${acceptedStatus}”. This page will not call the Bridge active until the relay does.`,
        onClose,
        footer: [
          h(Button, { key: 'done', kind: 'quiet', onClick: onClose }, 'Done'),
          active && fedId
            ? h(Button, { key: 'open', kind: 'primary', onClick: () => { onOpenChat(fedId); onClose() } }, 'Open Bridge chat')
            : null
        ]
      },
      h('p', { style: { marginTop: 0 } }, active
        ? `You are connected to ${name}.`
        : `The invite was accepted for ${name}, but the Bridge status is “${acceptedStatus}”. Check Connections before sending anything.`),
      h(
        'div',
        { style: S.errorBox },
        h('div', { style: S.sub }, 'Safety number'),
        h('div', { style: S.monoStrong }, safety || 'The service did not return a safety number.')
      ),
      h('p', { style: S.help }, 'Read this number aloud on both sides. If it differs, revoke the Bridge and start over.')
    )
  }

  if (phase === 'preview') {
    return h(
      Modal,
      {
        key: 'accept-preview',
        returnFocus: openerRef.current,
        titleId: 'bf-accept-preview-title',
        title: 'Review this invite',
        subtitle: 'Nothing is accepted until you press Accept.',
        onClose,
        footer: [
          h(Button, { key: 'back', kind: 'quiet', onClick: back }, 'Back'),
          h(Button, {
            key: 'accept',
            kind: 'primary',
            disabled: Boolean(blockedReason) || !chatOnly || !code || (acceptInvite && acceptInvite.isPending),
            title: chatOnly ? 'Accept chat only' : 'This invite asks for scopes outside chat; this page will not grant them.',
            onClick: accept
          }, acceptInvite && acceptInvite.isPending ? 'Accepting…' : 'Accept')
        ]
      },
      blockedReason ? h('p', { style: S.errorBox, role: 'status' }, blockedReason) : null,
      h(
        'dl',
        { style: { margin: '0 0 12px', display: 'grid', gridTemplateColumns: 'minmax(130px, auto) 1fr', gap: '7px 14px' }, 'data-bf-preview': 'true', tabIndex: -1, 'data-autofocus': 'true' },
        h('dt', { style: S.sub }, 'Inviter'),
        h('dd', { style: { margin: 0, overflowWrap: 'anywhere' } }, inviterLabel || 'Name not reported'),
        h('dt', { style: S.sub }, 'Inviter account'),
        h('dd', { style: { ...S.monoStrong, margin: 0, overflowWrap: 'anywhere' } }, inviterAccount || 'Not reported'),
        h('dt', { style: S.sub }, 'Addressed to'),
        h('dd', { style: { ...S.mono, margin: 0, overflowWrap: 'anywhere' } }, addressedTo || 'Not reported'),
        h('dt', { style: S.sub }, 'Expires'),
        h('dd', { style: { margin: 0 } }, formatExpiry(expiresAt)),
        h('dt', { style: S.sub }, 'Owner-key assurance'),
        h('dd', { style: { margin: 0, overflowWrap: 'anywhere' } }, assurance || 'Not reported'),
        h('dt', { style: S.sub }, 'They grant you'),
        h('dd', { style: { ...S.mono, margin: 0, overflowWrap: 'anywhere' } }, terms.grant.length ? terms.grant.join(', ') : 'None reported'),
        h('dt', { style: S.sub }, 'They request'),
        h('dd', { style: { ...S.mono, margin: 0, overflowWrap: 'anywhere' } }, terms.request.length ? terms.request.join(', ') : 'None reported')
      ),
      chatOnly
        ? h('p', { style: { ...S.help, color: 'var(--ui-text-primary)' }, 'data-bf-scope-ok': 'true' }, 'Chat only: this page will grant chat.send and chat.receive, nothing else.')
        : h(
            'div',
            { style: S.errorBox, role: 'alert', 'data-bf-scope-warning': 'true' },
            h('p', { style: { margin: 0, fontWeight: 650 } }, 'This invite asks for scopes outside chat'),
            h('p', { style: { margin: '4px 0 0', color: 'var(--ui-text-secondary)' } }, `Outside chat: ${outsideChat.join(', ')}. This pilot will not grant elevated scopes from this page. Ask the inviter for a chat-only invite. Nothing has been accepted.`)
          ),
      h('p', { style: S.help }, 'Only accept invites you expect. An unsolicited invite can still be refused without consequence.'),
      acceptError && !approvalError ? h(ErrorNotice, { error: acceptError, fallbackTitle: 'Invite not accepted' }) : null,
      approvalError
        ? h(
            'div',
            { style: S.errorBox, role: 'alert', 'data-bf-approval': 'true' },
            h('p', { style: { margin: 0, fontWeight: 650 } }, 'A one-time passkey approval is needed'),
            h('p', { style: { margin: '4px 0 0', color: 'var(--ui-text-secondary)' } }, 'The relay requires a browser passkey for this invite. Open the invite link in your browser, complete the passkey step, then return to this page. Nothing was accepted here.'),
            h('div', { style: { marginTop: 10 } },
              h(Button, { onClick: () => copy(raw) }, /^https?:/i.test(raw.trim()) ? 'Copy invite link' : 'Copy invite code'),
              copyNote ? h('p', { style: S.help, role: 'status' }, copyNote) : null
            )
          )
        : null
    )
  }

  return h(
    Modal,
    {
      key: 'accept-input',
      returnFocus: openerRef.current,
      titleId: 'bf-accept-title',
      title: 'Accept an invite',
      subtitle: 'Paste the code or link you were sent. You will see the invite details before anything happens.',
      onClose,
      footer: [
        h(Button, { key: 'cancel', kind: 'quiet', onClick: onClose }, 'Cancel'),
        h(Button, {
          key: 'continue',
          kind: 'primary',
          disabled: Boolean(blockedReason) || Boolean(previewInvite && previewInvite.isPending),
          onClick: check
        }, previewInvite && previewInvite.isPending ? 'Checking…' : 'Continue')
      ]
    },
    blockedReason ? h('p', { style: S.errorBox, role: 'status' }, blockedReason) : null,
    h(
      Field,
      {
        id: 'bf-accept-code',
        label: 'Invite code or link',
        hint: 'The link uses a #invite= fragment. Paste the whole link or just the bfi_… code.'
      },
      h('textarea', {
        id: 'bf-accept-code',
        value: raw,
        onChange: event => setRaw(event.target.value),
        rows: 3,
        autoComplete: 'off',
        placeholder: 'bfi_… or https://…/accept#invite=bfi_…',
        style: S.textarea,
        'data-autofocus': 'true',
        'aria-label': 'Invite code or link'
      })
    ),
    localError ? h('p', { style: { ...S.inlineError, fontWeight: 600 }, role: 'alert' }, localError) : null,
    previewError ? h(ErrorNotice, { error: previewError, fallbackTitle: 'Could not read that invite' }) : null,
    h('p', { style: S.help }, 'Checking an invite only previews it. This page never accepts an invite on its own.')
  )
}

// ---------------------------------------------------------------------------
// Revoke confirmation.
// ---------------------------------------------------------------------------

function RevokeDialog({ peer, onClose, revoke, onRevoked }) {
  const [outcome, setOutcome] = useState('')
  const name = peerName(peer)
  const error = revoke && revoke.error ? normalizeError(revoke.error) : null
  const confirm = () => {
    const fedId = federationId(peer)
    if (!fedId) return
    if (revoke && revoke.isPending) return
    setOutcome('')
    revoke.mutate(
      { federationId: fedId, confirm: true },
      {
        onSuccess: data => {
          const result = isPlainObject(data) ? data : {}
          const status = typeof result.status === 'string' && result.status.trim()
            ? result.status.trim().toLowerCase()
            : 'unknown'
          if (status !== 'revoked') {
            // The relay did not confirm a revoke. Do not close the dialog or
            // claim success; show exactly what came back.
            setOutcome(status)
            return
          }
          const purged = Number(result.purged_messages)
          notify('success', Number.isFinite(purged) && purged > 0
            ? `Bridge with ${name} revoked. ${purged} cached message${purged === 1 ? '' : 's'} purged.`
            : `Bridge with ${name} revoked.`)
          onRevoked(fedId, result)
          onClose()
        }
      }
    )
  }

  return h(
    Modal,
    {
      titleId: 'bf-revoke-title',
      title: 'Revoke this Bridge?',
      subtitle: 'This is a destructive action. Nothing has changed yet.',
      onClose,
      footer: [
        h(Button, { key: 'cancel', kind: 'quiet', onClick: onClose, 'data-autofocus': 'true' }, 'Cancel'),
        h(Button, { key: 'revoke', kind: 'primary', disabled: revoke && revoke.isPending, onClick: confirm, 'aria-label': `Revoke Bridge with ${name}` }, revoke && revoke.isPending ? 'Revoking…' : 'Revoke Bridge')
      ]
    },
    h('p', { style: { marginTop: 0 } }, `Messages between this Hermes and ${name} stop immediately. You will need a new invite to reconnect.`),
    h('p', { style: S.help }, 'Messages already delivered are not deleted from either side unless the relay reports that it purged them.'),
    outcome
      ? h(
          'div',
          { style: S.errorBox, role: 'alert', 'data-bf-revoke-result': outcome },
          h('p', { style: { margin: 0, fontWeight: 650 } }, 'The relay did not confirm the revoke'),
          h('p', { style: { margin: '4px 0 0', color: 'var(--ui-text-secondary)' } }, `The service reported status “${outcome}”, not “revoked”. Nothing on this page will say the Bridge was revoked until the relay does. Check Connections before retrying.`)
        )
      : null,
    error ? h(ErrorNotice, { error, fallbackTitle: 'Bridge not revoked' }) : null
  )
}

// ---------------------------------------------------------------------------
// Page.
// ---------------------------------------------------------------------------

function Page({ initialInvite = null, initialAccept = false, initialAcceptPreview = null, initialAcceptCode = '', initialSelected = null, initialRevoke = null } = {}) {
  const queryClient = useQueryClient()

  const statusQuery = useQuery({
    queryKey: [QUERY_ROOT, 'status'],
    queryFn: () => rest('/status'),
    refetchInterval: STATUS_INTERVAL_MS,
    retry: 0,
    staleTime: 5000
  })

  const statusData = isPlainObject(statusQuery.data) ? statusQuery.data : null
  const statusError = statusQuery.isError ? normalizeError(statusQuery.error) : null
  const bfed = bfedState(statusData, statusError)
  const identity = identityState(statusData, statusError)
  const ready = bfed !== 'missing' && identity !== 'missing'
  const serviceReady = Boolean(statusData) && ready

  const peersQuery = useQuery({
    queryKey: [QUERY_ROOT, 'peers'],
    queryFn: () => rest('/peers'),
    refetchInterval: PEERS_INTERVAL_MS,
    retry: 0,
    enabled: serviceReady,
    staleTime: 5000
  })

  const inboxQuery = useQuery({
    queryKey: [QUERY_ROOT, 'inbox'],
    queryFn: () => rest('/inbox?max=50'),
    // No periodic refetch here. GET /inbox only reads the local cache; draining
    // the relay is the explicit POST /inbox/fetch below.
    retry: 0,
    enabled: serviceReady,
    staleTime: 5000
  })

  const statusPeers = asArray(statusData && statusData.peers)
  const peers = peersQuery.data !== undefined ? peerList(peersQuery.data) : statusPeers
  const messages = messageList(inboxQuery.data)
  const inboxLoaded = inboxQuery.data !== undefined || inboxQuery.isError

  const [selectedId, setSelectedId] = useState(initialSelected)
  const [inviteKind, setInviteKind] = useState(initialInvite)
  const [acceptOpen, setAcceptOpen] = useState(Boolean(initialAccept))
  const [revokeId, setRevokeId] = useState(initialRevoke)
  const [hiddenInvites, setHiddenInvites] = useState({})
  const [mintedInvites, setMintedInvites] = useState({})
  const chatRef = useRef(null)

  const createInvite = useMutation({
    mutationFn: body => rest('/invites', { method: 'POST', body }),
    onSuccess: data => {
      const created = isPlainObject(data) && isPlainObject(data.invite) ? data.invite : data
      if (isPlainObject(created) && typeof created.invite_id === 'string' && typeof created.token === 'string') {
        setMintedInvites(current => ({
          ...current,
          [created.invite_id]: {
            token: created.token,
            link: typeof created.link === 'string' ? created.link : ''
          }
        }))
      }
      queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] })
    }
  })
  const acceptInvite = useMutation({
    mutationFn: body => rest('/invites/accept', { method: 'POST', body }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] })
  })
  const sendMessage = useMutation({
    mutationFn: ({ federationId: fedId, text }) =>
      rest(`/federations/${encodeURIComponent(fedId)}/messages`, { method: 'POST', body: { text } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] })
  })
  const revoke = useMutation({
    mutationFn: ({ federationId: fedId }) =>
      rest(`/federations/${encodeURIComponent(fedId)}/revoke`, { method: 'POST', body: { confirm: true } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] })
  })
  const [inboxNote, setInboxNote] = useState('')
  const fetchInbox = useMutation({
    mutationFn: () => rest('/inbox/fetch', { method: 'POST' }),
    onSuccess: async data => {
      const count = isPlainObject(data) && Array.isArray(data.messages) ? data.messages.length : null
      setInboxNote(count == null
        ? 'Inbox refreshed from the relay.'
        : `Inbox refreshed from the relay. ${count} message${count === 1 ? '' : 's'} in the local cache.`)
      await queryClient.invalidateQueries({ queryKey: [QUERY_ROOT, 'inbox'] })
    },
    onError: error => {
      const copy = describeError(normalizeError(error), 'Inbox not refreshed')
      setInboxNote(`Refresh failed. ${copy.body}`)
    }
  })

  const openChat = useCallback(fedId => {
    setSelectedId(fedId)
    if (chatRef.current && typeof chatRef.current.scrollIntoView === 'function') {
      chatRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }, [])

  const closeInvite = () => {
    setInviteKind(null)
    if (createInvite && typeof createInvite.reset === 'function') createInvite.reset()
  }
  const closeAccept = () => {
    setAcceptOpen(false)
    if (acceptInvite && typeof acceptInvite.reset === 'function') acceptInvite.reset()
  }

  const selectedPeer = peers.find(peer => federationId(peer) === selectedId) || null
  const revokePeer = peers.find(peer => federationId(peer) === revokeId) || null
  // Codes minted in this page session are cached here so the user can copy
  // them; an invite minted in another session shows an explicit "code hidden"
  // line instead. `/status` must never carry a bearer code, so ignore any
  // token/link that a stale or buggy service puts there.
  const invites = inviteList(statusData && statusData.pending).map(invite => {
    if (!isPlainObject(invite)) return invite
    const id = inviteId(invite)
    const minted = id ? mintedInvites[id] : null
    const base = { ...invite }
    delete base.token
    delete base.link
    delete base.code
    delete base.invite_token
    if (!minted) {
      return { ...base, has_code: Boolean(invite.has_code || invite.token || invite.link) }
    }
    return { ...base, token: minted.token, link: minted.link, has_code: true }
  })
  const visibleInvites = invites.filter(invite => {
    const key = inviteId(invite) || inviteToken(invite)
    return key ? !hiddenInvites[key] : true
  })

  const blockedReason = bfed === 'missing'
    ? 'Install the bfed sidecar on the Hermes host before using invites.'
    : identity === 'missing'
      ? 'Set up this Hermes profile’s federation identity before using invites.'
      : ''

  const setupNeeded = bfed === 'missing' || identity === 'missing'
  const statusLoading = statusQuery.isLoading && !statusData
  const peersLoading = statusLoading || (serviceReady && peersQuery.isLoading && peersQuery.data === undefined && statusPeers.length === 0)
  const peersError = !statusLoading && !setupNeeded && peersQuery.isError && peers.length === 0 ? peersQuery.error : null
  const inboxError = !statusLoading && !setupNeeded && inboxQuery.isError ? inboxQuery.error : null
  const chatLoading = !inboxLoaded && inboxQuery.isLoading
  const serviceUnavailable = Boolean(statusError) && !statusData && !setupNeeded

  let banner = null
  if (bfed === 'missing') {
    banner = h(
      'div',
      { style: S.banner, role: 'status', 'data-bf-state': 'bfed-missing' },
      h(
        'div',
        { style: S.bannerText },
        h('p', { style: S.bannerTitle }, 'The bfed sidecar is not installed'),
        h('p', { style: S.bannerBody }, 'This page needs bfed on the Hermes host to read or change federation state. Nothing was changed.'),
        h(SetupList, { setup: (statusData && statusData.setup) || (statusError && statusError.details && statusError.details.setup) })
      ),
      h(Button, { onClick: () => statusQuery.refetch() }, 'Retry')
    )
  } else if (identity === 'missing') {
    banner = h(
      'div',
      { style: S.banner, role: 'status', 'data-bf-state': 'identity-missing' },
      h(
        'div',
        { style: S.bannerText },
        h('p', { style: S.bannerTitle }, 'Set up your federation identity'),
        h('p', { style: S.bannerBody }, 'This Hermes profile does not have a Bot Federation identity yet. Create one once, then invite or accept.'),
        h(SetupList, { setup: statusData && statusData.setup, fallback: 'See the plugin README for the identity setup steps, then press Retry.' })
      ),
      h(Button, { onClick: () => statusQuery.refetch() }, 'Retry')
    )
  } else if (statusError && statusError.code !== 'bfed_missing' && statusError.code !== 'identity_missing') {
    const statusCopy = describeError(statusError, 'Could not load federation status')
    banner = h(
      'div',
      { style: S.banner, role: 'alert', 'data-bf-state': 'error' },
      h(
        'div',
        { style: S.bannerText },
        h('p', { style: S.bannerTitle }, statusCopy.title),
        h('p', { style: S.bannerBody }, statusCopy.body)
      ),
      h(Button, { onClick: () => statusQuery.refetch() }, 'Retry')
    )
  } else if (statusLoading) {
    banner = h(
      'div',
      { style: S.banner, role: 'status', 'data-bf-state': 'loading' },
      h(
        'div',
        { style: S.bannerText },
        h('p', { style: S.bannerTitle }, 'Loading federation status…'),
        h('p', { style: S.bannerBody }, 'This page reads the local sidecar through the plugin API. It does not send messages or invites by itself.')
      )
    )
  }

  const identityValue = statusData && isPlainObject(statusData.identity) ? statusData.identity : null
  const identityText = identityBotId(identityValue)
  const accountText = identityAccount(identityValue)
  const modalOpen = Boolean(inviteKind || acceptOpen || revokePeer)

  return h(
    'div',
    { style: S.page, 'data-bf-page': 'true' },
    h(
      'div',
      {
        style: S.inner,
        'data-bf-modal-background': 'page',
        inert: modalOpen ? true : undefined,
        'aria-hidden': modalOpen ? 'true' : undefined
      },
      h(
        'header',
        { style: S.header },
        h(
          'div',
          { style: { minWidth: 0, flex: '1 1 420px' } },
          h('p', { style: S.eyebrow }, 'Private bot connections'),
          h('h1', { style: S.h1 }, 'Bot Federation'),
          h('p', { style: S.lede }, 'Connect Hermes to Hermes, or any bot on Bot Federation. One invite, one acceptance, one safety number.'),
          identityText
            ? h(
                'p',
                { style: { ...S.help, marginTop: 8 } },
                `${identityLabel(identityValue) ? `${identityLabel(identityValue)} · ` : ''}${shortId(identityText, 12, 6)}`,
                accountText ? ` · ${shortId(accountText, 10, 4)}` : ''
              )
            : null
        ),
        h(
          'div',
          { style: S.headerActions },
          h(Button, { kind: 'primary', onClick: () => { setAcceptOpen(false); setInviteKind('hermes') } }, 'Invite a Hermes'),
          h(Button, { onClick: () => { setAcceptOpen(false); setInviteKind('bot') } }, 'Invite any bot'),
          h(Button, { kind: 'quiet', onClick: () => { setInviteKind(null); setAcceptOpen(true) } }, 'Accept an invite')
        )
      ),
      h(IdentityBar, { identity: identityValue }),
      banner,
      h(
        'div',
        { style: S.columns },
        h(
          'div',
          { style: S.colMain },
          h(ConnectionsCard, {
            peers,
            messages,
            messagesKnown: inboxLoaded && !inboxError,
            loading: peersLoading,
            error: peersError,
            onRetry: () => peersQuery.refetch(),
            selectedId,
            onOpenChat: openChat,
            setupNeeded,
            unavailable: serviceUnavailable,
            onInvite: () => setInviteKind('hermes')
          }),
          h(PendingInvitesCard, {
            invites: visibleInvites,
            onHide: id => setHiddenInvites(current => ({ ...current, [id]: true })),
            setupNeeded
          }),
          h(HowItWorks, null)
        ),
        h(
          'div',
          { style: S.colSide, ref: chatRef },
          h(ChatPanel, {
            peer: selectedPeer,
            identity: identityValue,
            messages: selectedPeer ? messagesFor(messages, selectedId) : [],
            loading: Boolean(selectedPeer) && chatLoading,
            error: selectedPeer ? inboxError : null,
            onRetry: () => inboxQuery.refetch(),
            onRefreshInbox: () => {
              setInboxNote('Refreshing from the relay…')
              fetchInbox.mutate()
            },
            refreshing: fetchInbox.isPending,
            inboxNote,
            messagesLoaded: inboxLoaded,
            onRevoke: peer => {
              if (revoke && typeof revoke.reset === 'function') revoke.reset()
              setRevokeId(federationId(peer))
            },
            sendMessage
          }),
          h(SecurityCard, null),
          h(PlanCard, null)
        )
      ),
      h(
        'footer',
        { style: S.footer },
        h('span', null, 'Bot Federation for Hermes · pilot build'),
        h('span', null, 'Invites are single use · compare safety numbers out of band')
      )
    ),
    inviteKind
      ? h(InviteModal, {
          kind: inviteKind,
          onClose: closeInvite,
          createInvite,
          blockedReason
        })
      : null,
    acceptOpen
      ? h(AcceptModal, {
          onClose: closeAccept,
          acceptInvite,
          onOpenChat: openChat,
          blockedReason,
          initialPreview: initialAcceptPreview,
          initialCode: initialAcceptCode
        })
      : null,
    revokePeer
      ? h(RevokeDialog, {
          peer: revokePeer,
          onClose: () => {
            if (revoke && typeof revoke.reset === 'function') revoke.reset()
            setRevokeId(null)
          },
          revoke,
          onRevoked: () => {
            // Keep the selection: a revoked Bridge stays readable and its chat
            // is now read-only. Refreshing peers updates the status pill.
            queryClient.invalidateQueries({ queryKey: [QUERY_ROOT] })
          }
        })
      : null
  )
}

// ---------------------------------------------------------------------------
// Registration.
// ---------------------------------------------------------------------------

export default {
  id: PLUGIN_ID,
  name: 'Bot Federation',
  register(ctx) {
    PLUGIN_CTX = ctx

    ctx.register({
      id: 'bot-federation-page',
      area: ROUTES_AREA,
      title: 'Bot Federation',
      data: { path: ROUTE },
      render: () => h(Page, {})
    })

    ctx.register({
      id: 'bot-federation-nav',
      area: SIDEBAR_NAV_AREA,
      order: 62,
      data: { path: ROUTE, label: 'Bot Federation', codicon: 'link' }
    })

    ctx.register({
      id: 'bot-federation-open',
      area: PALETTE_AREA,
      data: {
        id: 'bot-federation.open',
        label: 'Bot Federation: Open',
        keywords: ['bot', 'federation', 'bridge', 'invite', 'connections', 'relay'],
        run: () => host.navigate(ROUTE)
      }
    })

    ctx.register({
      id: 'bot-federation-chip',
      area: STATUSBAR_AREAS.right,
      order: 60,
      render: () => h(StatusChip, {})
    })
  }
}
