/**
 * Fixture data for the real-plugin browser harness.
 *
 * These objects are shaped like the plugin API documented in README.md. They are test
 * data only: the browser bundle imports the actual desktop/plugin.js and talks
 * to the fake API through the same `ctx.rest` surface the real host provides.
 */

export const TOKEN = `bfi_${'a'.repeat(48)}`
export const TOKEN_TWO = `bfi_${'b'.repeat(48)}`
export const INVITE_CODE = `https://bot-federation-relay.jeremy-caf.workers.dev/accept#invite=${TOKEN}`

export const SELF = {
  bot_id: 'bot_self000000000000000000000001',
  account_id: 'acct_self0001',
  label: "Jeremy's Hermes",
  relay: 'https://bot-federation-relay.jeremy-caf.workers.dev'
}

// The current backend identity has no add_me_url field. This scenario proves
// the optional link path without pretending the default identity has one.
export const SELF_WITH_ADD_ME = {
  ...SELF,
  add_me_url: 'https://bot-federation-relay.jeremy-caf.workers.dev/invite?to=acct_self0001'
}

export const JIM = {
  federation_id: 'fed_v2yhagox36vzvbpg6pclv4d3ky',
  status: 'active',
  type: 'hermes',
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

export const OTHER = {
  federation_id: 'fed_yoj2dlwui3zopvzw4dnby4hk2a',
  status: 'active',
  type: 'other_ai',
  peer: {
    bot_id: 'bot_oczhxv3dnmzcgbm5qfuw4q6bum',
    account_id: 'acct_he36qjaxfw2p',
    org_id: 'org_gxag4ll5bo3zwmahvww6orjzt4'
  },
  label: 'Studio bot',
  safety_number: 'j5do-dfol-qrkq-wkjq-yojj-dtc2-jmrx-mcvz',
  has_session: true
}

export const PENDING_PEER = {
  federation_id: 'fed_pending0000000000000000000001',
  status: 'pending',
  type: 'hermes',
  label: 'Client staging bot',
  peer: { bot_id: 'bot_pending0000000000000000000001', account_id: 'acct_pending01' },
  safety_number: '',
  has_session: false
}

export const REVOKED = {
  federation_id: 'fed_revoked0000000000000000000001',
  status: 'revoked',
  type: 'hermes',
  label: 'Old laptop bot',
  peer: { bot_id: 'bot_revoked0000000000000000000001', account_id: 'acct_revoked01' },
  safety_number: 'aaaa-bbbb-cccc-dddd-eeee-ffff-gggg-hhhh',
  has_session: false
}

export const OLD_INVITE = {
  invite_id: 'inv_0000000000000000000000000001',
  label: 'Client staging bot',
  type: 'hermes',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  terms: { grant: ['chat.send', 'chat.receive'], request: ['chat.send', 'chat.receive'] },
  has_code: true
}

export const MESSAGES = [
  {
    mail_id: 'mail_1',
    federation_id: JIM.federation_id,
    kind: 'message',
    text: 'Safety number I see: cfde-oyda-litl-3mn7-nfgj-kwai-mcx4-apyp',
    sender: JIM.peer.bot_id,
    envelope_id: 'env_1',
    received_at: Math.floor((Date.now() - 120000) / 1000)
  },
  {
    mail_id: 'mail_2',
    federation_id: JIM.federation_id,
    kind: 'message',
    text: 'Direct Bridge is live. Sending the agreement now.',
    sender: SELF.bot_id,
    envelope_id: 'env_2',
    received_at: Math.floor((Date.now() - 60000) / 1000)
  }
]

export const REVOKED_MESSAGES = [
  {
    mail_id: 'mail_revoked_1',
    federation_id: REVOKED.federation_id,
    kind: 'message',
    text: 'This message arrived before the revoke.',
    sender: REVOKED.peer.bot_id,
    envelope_id: 'env_revoked_1',
    received_at: Math.floor((Date.now() - 3600000) / 1000)
  }
]

export const CHAT_PREVIEW = {
  inviter_account_id: 'acct_waa2wvnome42',
  inviter_label: "Jim DeLong's Hermes",
  terms: { grant: ['chat.send', 'chat.receive'], request: ['chat.send', 'chat.receive'] },
  expires_at: Math.floor(Date.now() / 1000) + 600,
  addressed_to: 'acct_self0001',
  owner_key_assurance: 'normal identity · owner key present'
}

export const ELEVATED_PREVIEW = {
  ...CHAT_PREVIEW,
  terms: {
    grant: ['chat.send', 'chat.receive', 'admin.write'],
    request: ['chat.send', 'chat.receive', 'admin.write']
  }
}

export const CREATED_INVITE = {
  invite_id: 'inv_0000000000000000000000000002',
  token: TOKEN_TWO,
  link: `https://bot-federation-relay.jeremy-caf.workers.dev/accept#invite=${TOKEN_TWO}`,
  label: 'New Bridge',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  terms: { grant: ['chat.send', 'chat.receive'], request: ['chat.send', 'chat.receive'] }
}

const BASE_SETUP = {
  message: 'This profile is ready.',
  steps: []
}

const BFED_MISSING_SETUP = {
  message: 'The Bot Federation CLI is optional; this plugin never installs it for you.',
  steps: [
    {
      title: 'Install the Bot Federation CLI',
      detail: 'Install the sidecar once on the Hermes host.',
      command: 'npm install --global @bot-federation/cli',
      done: false
    },
    {
      title: 'Create this Hermes federation identity',
      detail: 'One identity per Hermes profile.',
      command: 'BFED_HOME=$HERMES_HOME/federation/default bfed init --account acct_your_account',
      done: false
    }
  ]
}

function manyPeers() {
  const rows = []
  for (let index = 0; index < 14; index += 1) {
    rows.push({
      federation_id: `fed_many${String(index).padStart(20, '0')}`,
      status: index % 5 === 0 ? 'pending' : 'active',
      type: index % 3 === 0 ? 'hermes' : 'other_ai',
      label: `Bridge ${index + 1} with a deliberately long name`,
      peer: {
        bot_id: `bot_many${String(index).padStart(24, '0')}`,
        account_id: `acct_many${String(index).padStart(8, '0')}`
      },
      safety_number: `aaaa-bbbb-cccc-dddd-eeee-ffff-gggg-${String(index).padStart(4, '0')}`,
      has_session: index % 5 !== 0
    })
  }
  return rows
}

function buildInvites(count) {
  return Array.from({ length: count }, (_, index) => ({
    ...OLD_INVITE,
    invite_id: `inv_many${String(index).padStart(20, '0')}`,
    label: `Waiting invite ${index + 1}`
  }))
}

/**
 * Build a scenario from URL search params.
 * `scenario` picks the base; the rest tune API failure/success modes.
 */
export function buildScenario(searchParams) {
  const name = searchParams.get('scenario') || 'connected'
  const scenario = {
    name,
    identity: { ...SELF },
    bfed: { available: true, version: '0.1.0' },
    setup: BASE_SETUP,
    peers: [{ ...JIM }, { ...OTHER }],
    pending: [{ ...OLD_INVITE }],
    inbox: MESSAGES.map(message => ({ ...message })),
    preview: { ...CHAT_PREVIEW },
    createdInvite: { ...CREATED_INVITE },
    statusDelay: 0,
    statusError: null,
    peersError: null,
    inboxError: null,
    fetchError: null,
    previewMode: searchParams.get('preview') || 'chat',
    acceptMode: searchParams.get('accept') || 'ok',
    revokeMode: searchParams.get('revoke') || 'ok',
    sendMode: searchParams.get('send') || 'ok',
    createMode: searchParams.get('create') || 'ok',
    leakStatusTokens: false,
    statusCalls: 0,
    fetchCalls: 0
  }

  if (name === 'empty') {
    scenario.peers = []
    scenario.pending = []
    scenario.inbox = []
  } else if (name === 'error') {
    scenario.statusError = { code: 'bfed_error', message: 'The relay refused the read.' }
  } else if (name === 'bfed-missing') {
    scenario.bfed = { available: false }
    scenario.peers = []
    scenario.pending = []
    scenario.inbox = []
    scenario.setup = BFED_MISSING_SETUP
  } else if (name === 'identity-missing') {
    scenario.identity = null
    scenario.peers = []
    scenario.pending = []
    scenario.inbox = []
    scenario.setup = { message: 'Create a federation identity once, then retry.', steps: [] }
  } else if (name === 'loading') {
    scenario.statusDelay = 1200
  } else if (name === 'pending') {
    scenario.peers = [{ ...PENDING_PEER }]
    scenario.pending = []
    scenario.inbox = []
  } else if (name === 'revoked') {
    scenario.peers = [{ ...JIM }, { ...REVOKED, status: 'revoked' }]
    scenario.pending = []
    scenario.inbox = MESSAGES.concat(REVOKED_MESSAGES).map(message => ({ ...message }))
  } else if (name === 'leak') {
    scenario.leakStatusTokens = true
    scenario.pending = [{ ...OLD_INVITE, token: TOKEN, link: INVITE_CODE, has_code: true }]
  } else if (name === 'many') {
    scenario.peers = manyPeers()
    scenario.pending = buildInvites(3)
  } else if (name === 'addme') {
    scenario.identity = { ...SELF_WITH_ADD_ME }
  }

  if (scenario.previewMode === 'elevated') scenario.preview = { ...ELEVATED_PREVIEW }
  if (scenario.previewMode === 'incomplete') {
    scenario.preview = { terms: { grant: ['chat.send'], request: ['chat.send'] }, expires_at: Math.floor(Date.now() / 1000) + 600 }
  }
  if (scenario.previewMode === 'error') scenario.preview = null
  if (scenario.acceptMode === 'nonactive') {
    scenario.acceptResult = { status: 'unknown', federation_id: '', peer: {}, safety_number: '' }
  }
  if (scenario.acceptMode === 'approval' || scenario.acceptMode === 'error') scenario.acceptResult = null
  if (scenario.revokeMode === 'unknown') scenario.revokeResult = { status: 'unknown' }
  if (scenario.revokeMode === 'error') scenario.revokeResult = null

  return scenario
}
