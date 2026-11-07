/**
 * Browser entry for the real-plugin harness.
 *
 * Imports the actual desktop/plugin.js, registers its contributions through the
 * same `ctx.register` contract the Hermes desktop uses, and mounts the route
 * page and the status-bar chip with real React. All data goes through the fake
 * `ctx.rest` API configured from the URL scenario.
 */

import React from 'react'
import { createRoot } from 'react-dom/client'
import plugin from '../../../desktop/plugin.js'
import { __configure, rest } from '@hermes/plugin-sdk'
import { buildScenario } from './fixtures.js'

window.__BF_ERRORS__ = []
window.addEventListener('error', event => {
  window.__BF_ERRORS__.push(String(event.message || event.error || 'error'))
})
window.addEventListener('unhandledrejection', event => {
  window.__BF_ERRORS__.push(String(event.reason && event.reason.message ? event.reason.message : event.reason))
})

const params = new URLSearchParams(window.location.search)
const scenario = buildScenario(params)
__configure(scenario)

const registrations = []
const ctx = {
  register(contribution) {
    registrations.push(contribution)
  },
  rest(path, options) {
    return rest(path, options)
  }
}

plugin.register(ctx)

const page = registrations.find(item => item.area === 'routes')
const chip = registrations.find(item => item.area === 'statusBar.right')

window.__BF_REGISTRATIONS__ = registrations.map(item => ({
  id: item.id,
  area: item.area,
  path: item.data && item.data.path,
  label: item.data && item.data.label
}))

if (!page || typeof page.render !== 'function') {
  window.__BF_ERRORS__.push('route /bot-federation was not registered')
} else {
  createRoot(document.getElementById('page')).render(React.createElement(page.render))
}

if (!chip || typeof chip.render !== 'function') {
  window.__BF_ERRORS__.push('status-bar chip was not registered')
} else {
  createRoot(document.getElementById('chip')).render(React.createElement(chip.render))
}

requestAnimationFrame(() => {
  requestAnimationFrame(() => {
    window.__BF_READY__ = true
  })
})
