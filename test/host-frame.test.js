import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import test from 'node:test'
import vm from 'node:vm'

import { normalizeViewState } from '../host-data.js'

const root = new URL('../', import.meta.url)
const read = path => readFile(new URL(path, root), 'utf8')
const app = await read('app.js')
const packageJson = JSON.parse(await read('package.json'))
const slice = (source, from, to) => {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + from.length)
  assert.ok(start >= 0 && end > start, `missing source boundary: ${from}`)
  return source.slice(start, end)
}

test('package exports ./frame and builds the four standalone artifacts', async () => {
  assert.equal(packageJson.exports['./frame'], './dist/frame/index.html')
  assert.ok(packageJson.files.includes('dist/frame'))
  for (const name of ['index.html', 'frame.js', 'frame.css', 'protocol.json']) {
    const text = await read(`dist/frame/${name}`)
    assert.ok(text.length > 0, `${name} must not be empty`)
  }
  const protocol = JSON.parse(await read('dist/frame/protocol.json'))
  assert.equal(protocol.$id, 'https://dsh-synapse.invalid/protocol/session-map/v1.json')
  assert.equal(protocol.properties.version.const, 1)
  assert.equal(protocol.properties.cards.items.properties.variant.enum[0], 'standard')
})

test('standalone frame HTML is local-only, locks down connections and framing, and has no inline script', async () => {
  const html = await read('dist/frame/index.html')
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? ''
  assert.match(csp, /connect-src 'none'/)
  assert.match(csp, /frame-ancestors 'self'/)
  assert.match(csp, /script-src 'self'/)
  assert.match(csp, /form-action 'none'/)
  assert.doesNotMatch(html, /<script(?![^>]*src=)[^>]*>/i)
  assert.doesNotMatch(html, /https?:\/\//)
  assert.match(html, /src="\.\/frame\.js"/)
  assert.match(html, /href="\.\/frame\.css"/)
  const css = await read('dist/frame/frame.css')
  assert.doesNotMatch(css, /url\(/i)
  assert.doesNotMatch(css, /@import/i)
  assert.match(css, /width:\s*284px/)
  assert.match(css, /height:\s*220px/)
  assert.match(css, /width:\s*250px/)
  assert.match(css, /height:\s*190px/)
})

test('standalone assets are served without any additional referenced resource', async t => {
  const files = new Map()
  for (const name of ['index.html', 'frame.js', 'frame.css', 'protocol.json']) files.set(`/session-map/0.6.0-host.2/${name}`, await read(`dist/frame/${name}`))
  const requests = []
  const server = createServer((req, res) => {
    requests.push(req.url)
    const body = files.get(req.url)
    if (body === undefined) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': req.url.endsWith('.js') ? 'text/javascript' : req.url.endsWith('.css') ? 'text/css' : req.url.endsWith('.json') ? 'application/json' : 'text/html' })
    res.end(body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}/session-map/0.6.0-host.2/`
  const response = await fetch(`${base}index.html`)
  assert.equal(response.status, 200)
  const html = await response.text()
  const references = [...html.matchAll(/<(?:script|link)\b[^>]*(?:src|href)="([^"]+)"/g)].map(match => match[1])
  assert.deepEqual(references.sort(), ['./frame.css', './frame.js'])
  for (const reference of references) assert.equal((await fetch(new URL(reference, base))).status, 200)
  assert.deepEqual(requests.sort(), ['/session-map/0.6.0-host.2/frame.css', '/session-map/0.6.0-host.2/frame.js', '/session-map/0.6.0-host.2/index.html'])
})

test('host mode makes api, post and dshRpc inert before any browser request', async () => {
  const fetches = []
  const posts = []
  const context = vm.createContext({
    HOST_DATA_MODE: true,
    document: { baseURI: 'https://app.example.test/session-map/index.html' },
    window: { parent: {}, location: { origin: 'https://app.example.test' } },
    state: { pendingRpc: new Map() },
    fetch: (...args) => { fetches.push(args); throw new Error('host-data must not fetch') },
    crypto: { randomUUID: () => 'request-id' },
  })
  vm.runInContext([
    slice(app, 'async function api(', 'function settleRpc('),
    'globalThis.api = api; globalThis.post = post; globalThis.dshRpc = dshRpc',
  ].join('\n'), context)
  await assert.rejects(context.api('/synapse/api/workspaces'), /host-data|宿主/i)
  context.post('synapse:request-current')
  await assert.rejects(context.dshRpc('synapse:send-message', { text: 'no' }), /host-data|宿主/i)
  assert.equal(fetches.length, 0)
  assert.equal(posts.length, 0)
})

test('host startup sends no request-current, starts no poll and schedules no interval', () => {
  const calls = { bridge: 0, post: [], poll: 0, interval: 0, document: 0, window: 0 }
  const context = vm.createContext({
    HOST_DATA_MODE: true,
    HostData: { HostFrameBridge: class { start() { calls.bridge++ } } },
    hostInit() {}, hostUpdate() {}, applyHostTheme() {}, applyHostViewState() {}, handleHostCommand() {}, hostViewState() {}, showHostFatalError() {}, render() {}, pauseMapBodies() {},
    post: (...args) => calls.post.push(args),
    pollProjection: () => { calls.poll++ },
    queueFirstUseSupportPrompt() {},
    window: { addEventListener() { calls.window++ }, setInterval() { calls.interval++; return 1 } },
    document: { addEventListener() { calls.document++ } },
    setInterval: () => { calls.interval++; return 1 },
  })
  vm.runInContext(slice(app, "if (typeof HOST_DATA_MODE !== 'undefined' && HOST_DATA_MODE) {\n  hostBridge =", '// Serpentine wraps'), context)
  assert.equal(calls.bridge, 1)
  assert.deepEqual(calls.post, [])
  assert.equal(calls.poll, 0)
  assert.equal(calls.interval, 0)
})

test('DSH startup still requests current data and starts the existing one-second poll', () => {
  const calls = { bridge: 0, post: [], poll: 0, interval: 0, document: 0, window: 0 }
  const context = vm.createContext({
    HOST_DATA_MODE: false,
    HostData: { HostFrameBridge: class { start() { calls.bridge++ } } },
    hostInit() {}, hostUpdate() {}, applyHostTheme() {}, applyHostViewState() {}, handleHostCommand() {}, hostViewState() {}, showHostFatalError() {}, render() {}, pauseMapBodies() {},
    post: (...args) => calls.post.push(args),
    pollProjection: () => { calls.poll++; return Promise.resolve() },
    queueFirstUseSupportPrompt() {},
    window: { addEventListener() { calls.window++ }, setInterval() { calls.interval++; return 1 } },
    document: { addEventListener() { calls.document++ } },
    setInterval: () => { calls.interval++; return 1 },
  })
  vm.runInContext(slice(app, "if (typeof HOST_DATA_MODE !== 'undefined' && HOST_DATA_MODE) {\n  hostBridge =", 'let polling = false'), context)
  assert.equal(calls.bridge, 0)
  assert.deepEqual(calls.post, [['synapse:request-current']])
  assert.equal(calls.poll, 0)
  assert.equal(calls.interval, 0)
  const pollGuard = /if \(typeof HOST_DATA_MODE !== 'undefined' && !HOST_DATA_MODE\) \{\n  void pollProjection\(\)\.then\(queueFirstUseSupportPrompt\)\n  window\.setInterval\(\(\) => \{ void pollProjection\(\) \}, 1_000\)\n\}/.exec(app)?.[0]
  assert.ok(pollGuard, 'DSH poll must remain guarded from host-data mode')
  vm.runInContext(pollGuard, context)
  assert.equal(calls.poll, 1)
  assert.equal(calls.interval, 1)
})

test('host mode disables body hydration, support prompts and the settings info request', () => {
  const hydration = { paused: 0, synced: 0 }
  const hydrateContext = vm.createContext({
    HOST_DATA_MODE: true,
    state: { mapVisible: true },
    document: { hidden: false },
    bodyLoader: { pause() { hydration.paused++ }, sync() { hydration.synced++ } },
  })
  vm.runInContext(slice(app, 'function hydrateBodies()', 'function refreshLoadedBodies('), hydrateContext)
  hydrateContext.hydrateBodies()
  assert.equal(hydration.paused, 1)
  assert.equal(hydration.synced, 0)

  let timers = 0
  const supportContext = vm.createContext({
    HOST_DATA_MODE: true,
    state: { mapVisible: true },
    document: { hidden: false },
    window: { setTimeout() { timers++; return 1 } },
    hasDismissedSupportPrompt: () => false,
  })
  vm.runInContext(slice(app, 'function queueFirstUseSupportPrompt()', 'function openSupportPrompt()'), supportContext)
  supportContext.queueFirstUseSupportPrompt()
  assert.equal(timers, 0)

  let infoRequests = 0
  const settingsContext = vm.createContext({
    HOST_DATA_MODE: true,
    document: { querySelector() { throw new Error('host settings must not mount') } },
    api() { infoRequests++; return Promise.resolve({}) },
  })
  vm.runInContext(slice(app, 'function openSettings()', 'const SUPPORT_PROMPT_KEY'), settingsContext)
  settingsContext.openSettings()
  assert.equal(infoRequests, 0)
})

test('card geometry reads per-card dimensions instead of the DSH 310x276 constants', () => {
  const context = vm.createContext({ CARD_WIDTH: 310, CARD_HEIGHT: 276 })
  vm.runInContext([
    slice(app, 'function overlapsCard(', 'function firstAvailableCardPosition('),
    slice(app, 'function connectorPathBetween(', 'function connectorPath('),
  ].join('\n'), context)
  assert.equal(context.cardWidth({ hostCard: true, width: 284, height: 220 }), 284)
  assert.equal(context.cardWidth({}), 310)
  assert.equal(context.cardHeight({ hostCard: true, width: 250, height: 190 }), 190)
  assert.equal(context.cardHeight({}), 276)
  const path = context.connectorPathBetween(
    { x: 0, y: 0 }, { x: 300, y: 0 },
    { width: 284, height: 220 }, { width: 250, height: 190 },
  )
  assert.match(path, /^M 284 110 /)
  assert.match(path, / 300 95$/)
})

test('the connector anchor follows the host layout instead of the longest delta', () => {
  const context = vm.createContext({ CARD_WIDTH: 310, CARD_HEIGHT: 276 })
  vm.runInContext(slice(app, 'function connectorPathBetween(', 'function connectorPath('), context)
  const parent = { x: 0, y: 0 }
  const child = { x: 400, y: 262 }
  const size = { width: 284, height: 220 }
  // Far to the side but one level down: a vertical tree still leaves the parent
  // bottom and enters the child top. Without the hint the horizontal delta wins
  // and the edge would wrap around the card instead.
  const vertical = context.connectorPathBetween(parent, child, size, size, 'vertical')
  assert.match(vertical, /^M 142 220 /)
  assert.match(vertical, / 542 262$/)
  const horizontal = context.connectorPathBetween(parent, child, size, size, 'horizontal')
  assert.match(horizontal, /^M 284 110 /)
  assert.match(horizontal, / 400 372$/)
  // The DSH canvas passes no hint and keeps the dominant-delta rule.
  assert.equal(
    context.connectorPathBetween(parent, child, size, size),
    context.connectorPathBetween(parent, child, size, size, undefined),
  )
})

test('the DSH page keeps its original asset path and never loads host-data.js', async () => {
  const index = await read('index.js')
  const page = slice(index, 'function page()', '/** Mount Synapse routes')
  assert.match(page, /browser-cache\.js/)
  assert.match(page, /app\.js/)
  assert.doesNotMatch(page, /host-data\.js|frame\.js/)
})

test('host view changes report the optimistic selection instead of the previous snapshot selection', () => {
  const context = vm.createContext({
    state: {
      selectedCardId: 'turn:optimistic',
      hostSnapshot: { selectedCardId: 'turn:previous' },
      canvasCamera: { x: 10, y: 20 },
      zoom: 1.5,
      cardPositions: new Map([['turn:optimistic', { x: 30, y: 40 }]]),
      collapsedCardIds: new Set(['turn:parent']),
      hostScopeMode: 'branch',
      layoutMode: 'horizontal',
      hostListMode: true,
    },
    HostData: { normalizeViewState },
  })
  vm.runInContext(slice(app, 'function hostViewState()', 'function hostActiveEndpoint('), context)
  const viewState = context.hostViewState()
  assert.equal(viewState.selectedCardId, 'turn:optimistic')
  assert.equal(viewState.scopeMode, 'branch')
  assert.equal(viewState.layoutMode, 'horizontal')
  assert.equal(viewState.listMode, true)
})
