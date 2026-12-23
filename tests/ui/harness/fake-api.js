/**
 * Fake plugin API for the browser harness.
 *
 * It speaks the same paths/shapes as dashboard/plugin_api.py documented in README.md
 * and records every call so the Playwright gate can prove that the page did
 * not accept/revoke/send without the explicit body it claims to send.
 */

export function apiError(status, code, message, details) {
  const payload = { error: { code, message, retryable: false } }
  if (details) payload.error.details = details
  const error = new Error(`${status}: ${JSON.stringify(payload)}`)
  error.code = code
  error.status = status
  error.body = payload
  return error
}

function stripInvite(invite) {
  const copy = { ...invite }
  delete copy.token
  delete copy.link
  delete copy.code
  delete copy.invite_token
  copy.has_code = Boolean(invite.has_code || invite.token || invite.link)
  return copy
}

export function createApi(scenario, options = {}) {
  const state = scenario
  const calls = []
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  let acceptedPeer = null

  async function request(path, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase()
    const body = opts.body && typeof opts.body === 'object' ? JSON.parse(JSON.stringify(opts.body)) : opts.body
    calls.push({ method, path, body: body === undefined ? null : body })
    const url = new URL(path, 'http://harness.local')
    const pathname = url.pathname

    if (state.statusDelay && pathname === '/status') await delay(state.statusDelay)

    if (pathname === '/status' && method === 'GET') {
      if (state.statusError) {
        throw apiError(503, state.statusError.code, state.statusError.message)
      }
      return {
        identity: state.identity ? { ...state.identity } : null,
        peers: state.peers.map(peer => ({ ...peer })),
        pending: state.pending.map(invite => (state.leakStatusTokens ? { ...invite } : stripInvite(invite))),
        setup: state.setup,
        bfed: state.bfed
      }
    }

    if (pathname === '/peers' && method === 'GET') {
      if (state.peersError) throw apiError(503, state.peersError.code, state.peersError.message)
      return { peers: state.peers.map(peer => ({ ...peer })) }
    }

    if (pathname === '/inbox' && method === 'GET') {
      if (state.inboxError) throw apiError(503, state.inboxError.code, state.inboxError.message)
      return { messages: state.inbox.map(message => ({ ...message })) }
    }

    if (pathname === '/inbox/fetch' && method === 'POST') {
      if (state.fetchError) throw apiError(503, 'bfed_error', 'The relay did not answer the inbox fetch.')
      state.fetchCalls += 1
      if (!state.inbox.some(message => message.mail_id === 'mail_refreshed')) {
        state.inbox.push({
          mail_id: 'mail_refreshed',
          federation_id: state.peers[0] ? state.peers[0].federation_id : 'fed_v2yhagox36vzvbpg6pclv4d3ky',
          kind: 'message',
          text: 'A message fetched by the explicit refresh.',
          sender: state.peers[0] ? state.peers[0].peer.bot_id : 'bot_peer',
          envelope_id: 'env_refreshed',
          received_at: Math.floor(Date.now() / 1000)
        })
      }
      return { messages: state.inbox.map(message => ({ ...message })), fetched: true }
    }

    if (pathname === '/invites/preview' && method === 'POST') {
      const code = body && typeof body.code === 'string' ? body.code : ''
      if (!/^bfi_[A-Za-z0-9_-]{20,200}$/.test(code)) {
        throw apiError(400, 'invalid_code', 'That invite code is not valid.')
      }
      if (state.previewMode === 'error') {
        throw apiError(400, 'invalid_code', 'That invite code is not valid.')
      }
      if (state.previewMode === 'elevated') {
        return { ...state.preview, terms: { grant: ['chat.send', 'chat.receive', 'admin.write'], request: ['chat.send', 'chat.receive', 'admin.write'] } }
      }
      return { ...state.preview }
    }

    if (pathname === '/invites' && method === 'POST') {
      if (state.createMode === 'error') throw apiError(400, 'invalid_target', 'That target is not valid.')
      const target = body && body.target ? String(body.target) : ''
      if (!target) throw apiError(400, 'invalid_target', 'That target is not valid.')
      const created = { ...state.createdInvite }
      if (body && typeof body.label === 'string' && body.label.trim()) created.label = body.label.trim()
      state.pending.push({
        invite_id: created.invite_id,
        label: created.label,
        type: 'hermes',
        expires_at: created.expires_at,
        terms: created.terms,
        has_code: true
      })
      return created
    }

    if (pathname === '/invites/accept' && method === 'POST') {
      if (!body || body.confirm !== true) {
        throw apiError(400, 'invalid_code', 'Accept requires confirm: true.')
      }
      if (state.acceptMode === 'approval') {
        throw apiError(409, 'human_approval_required', 'The relay requires a passkey for this invite.')
      }
      if (state.acceptMode === 'error') {
        throw apiError(400, 'invalid_code', 'That invite is no longer valid.')
      }
      if (state.acceptMode === 'nonactive') return { ...state.acceptResult }
      const consumed = state.pending[0]
      state.pending = state.pending.filter(invite => !consumed || invite.invite_id !== consumed.invite_id)
      acceptedPeer = {
        federation_id: 'fed_newbridge00000000000000000001',
        status: 'active',
        type: 'hermes',
        label: state.preview && state.preview.inviter_label ? state.preview.inviter_label : 'New Bridge',
        peer: {
          bot_id: 'bot_newbridge000000000000000001',
          account_id: state.preview && state.preview.inviter_account_id ? state.preview.inviter_account_id : 'acct_newbridge01'
        },
        safety_number: 'new1-safety-2222-3333-4444-5555-6666-7777',
        has_session: true
      }
      state.peers.push(acceptedPeer)
      return {
        status: 'active',
        federation_id: acceptedPeer.federation_id,
        peer: { ...acceptedPeer.peer },
        safety_number: acceptedPeer.safety_number
      }
    }

    const messageMatch = pathname.match(/^\/federations\/([^/]+)\/messages$/)
    if (messageMatch && method === 'POST') {
      if (state.sendMode === 'error') throw apiError(503, 'bfed_error', 'The relay refused the message.')
      const text = body && typeof body.text === 'string' ? body.text : ''
      if (!text.trim() || text.length > 8000) throw apiError(400, 'invalid_message', 'That message cannot be sent.')
      // A send writes no inbox cache entry in the real service; the relay and
      // the next explicit fetch own that. Do not pretend the message is cached.
      return { envelope_id: `env_sent_${Date.now()}`, seq: state.inbox.length + 1 }
    }

    const revokeMatch = pathname.match(/^\/federations\/([^/]+)\/revoke$/)
    if (revokeMatch && method === 'POST') {
      if (!body || body.confirm !== true) {
        throw apiError(400, 'invalid_federation', 'Revoke requires confirm: true.')
      }
      if (state.revokeMode === 'error') throw apiError(404, 'invalid_federation', 'That federation is not available.')
      if (state.revokeMode === 'unknown') return { ...state.revokeResult }
      const fedId = decodeURIComponent(revokeMatch[1])
      const peer = state.peers.find(row => row.federation_id === fedId)
      if (peer) peer.status = 'revoked'
      return { status: 'revoked', purged_messages: 0 }
    }

    throw apiError(404, 'bfed_error', `The harness has no route for ${method} ${pathname}.`)
  }

  return {
    request,
    calls,
    state,
    get acceptedPeer() { return acceptedPeer }
  }
}
