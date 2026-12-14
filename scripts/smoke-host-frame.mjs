import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { HOST_FRAME_VERSION } from '../host-data.js'

const root = new URL('../dist/frame/', import.meta.url)
// The version is read from the frame source, not copied here: a bump must not
// leave the probe pointing at an asset directory that no longer exists.
const framePath = `/session-map/${HOST_FRAME_VERSION}`
const chromeCandidates = [
  process.env.CHROME_PATH,
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean)
let chrome = null
for (const candidate of chromeCandidates) {
  try { await access(candidate); chrome = candidate; break } catch { /* try next */ }
}
assert.ok(chrome, 'Chrome/Chromium not found; set CHROME_PATH')

const snapshot = {
  version: 1,
  epoch: 'smoke-epoch',
  revision: 1,
  session: { id: 'smoke-session', title: '静态 frame 冒烟' },
  cards: [
    {
      id: 'turn:1', parentId: null, sourceNodeId: 'node-1', responseNodeId: 'answer-1',
      kind: 'question', variant: 'standard', title: '问题 <一>',
      answerPreview: '**回答** <img src=x onerror=alert(1)>', createdAt: '2026-12-07T10:00:00.000Z',
      status: 'answered', latestRunId: 'run-1', results: [{ kind: 'visualization', runId: 'run-1' }],
    },
    {
      id: 'turn:2', parentId: 'turn:1', sourceNodeId: 'node-2', responseNodeId: 'answer-2',
      kind: 'followup', variant: 'standard', title: '追问二', answerPreview: '回答二',
      createdAt: '2026-12-07T10:01:00.000Z', status: 'running', latestRunId: 'run-2', results: [],
    },
    {
      id: 'turn:side', parentId: 'turn:1', sourceNodeId: 'node-side', responseNodeId: null,
      kind: 'side', variant: 'side', title: '旁问', answerPreview: '', errorPreview: '失败原因',
      createdAt: '2026-12-07T10:02:00.000Z', status: 'failed', latestRunId: null, results: [],
    },
  ],
  edges: [
    { id: 'edge-1', from: 'turn:1', to: 'turn:2', kind: 'dialogue' },
    { id: 'edge-side', from: 'turn:1', to: 'turn:side', kind: 'side' },
  ],
  activePath: ['turn:1', 'turn:2'],
  selectedCardId: 'turn:2',
  readingCardId: 'turn:1',
}

const harness = `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>host-frame smoke</title></head><body>
<iframe id="frame" src="${framePath}/index.html" style="width:420px;height:720px"></iframe>
<pre id="result">pending</pre>
<script>
const frame = document.querySelector('#frame')
const result = { checks: [], messages: [], errors: [] }
const check = (name, value, detail = '') => result.checks.push({ name, ok: Boolean(value), detail })
const origin = location.origin
const snapshot = ${JSON.stringify(snapshot)}
const send = message => frame.contentWindow.postMessage({ protocolVersion: 1, ...message }, origin)
window.addEventListener('message', event => {
  if (event.source !== frame.contentWindow || event.origin !== origin) return
  const message = event.data
  if (message?.type === 'map:ready') {
    check('ready-version', message.protocolVersion === 1)
    send({ type: 'map:init', epoch: snapshot.epoch, revision: snapshot.revision, snapshot,
      theme: { tokens: { '--page': '#f7f7f2', '--panel-solid': '#ffffff', '--text': '#172033', '--accent': '#166534', '--danger': '#b84a4a' }, dark: false, reducedMotion: true },
      viewState: { version: 1, camera: { x: 0, y: 0, zoom: 1 }, positions: {}, collapsedIds: [], selectedCardId: 'turn:2', scopeMode: 'session', layoutMode: 'vertical', listMode: false } })
  } else result.messages.push(message)
})
frame.addEventListener('load', () => {
  setTimeout(() => {
    try {
      const doc = frame.contentDocument
      const cards = [...doc.querySelectorAll('[data-testid="map-card"]')]
      check('card-count', cards.length === 3, String(cards.length))
      const standard = cards.find(card => card.dataset.cardId === 'turn:1')
      const side = cards.find(card => card.dataset.cardId === 'turn:side')
      check('standard-size', standard?.offsetWidth === 284 && standard?.offsetHeight === 220, standard && [standard.offsetWidth, standard.offsetHeight].join('x'))
      check('side-size', side?.offsetWidth === 250 && side?.offsetHeight === 190, side && [side.offsetWidth, side.offsetHeight].join('x'))
      check('card-radius', standard && frame.contentWindow.getComputedStyle(standard).borderRadius === '10px')
      check('plain-text-preview', standard?.textContent.includes('**回答** <img src=x onerror=alert(1)>'))
      check('no-injected-image', doc.querySelectorAll('img').length === 0)
      check('visualization-label', [...doc.querySelectorAll('.host-result-badge')].some(badge => badge.textContent === '图表'))
      check('no-dsh-actions', doc.querySelectorAll('[data-action="create-session"], [data-action="open-branch"], [data-action="open-continue"], [data-action="open-dsh"]').length === 0)
      check('theme-token', doc.documentElement.style.getPropertyValue('--map-page').trim() === '#f7f7f2')
      const minimap = doc.querySelector('[data-testid="host-minimap"]')
      const miniCards = doc.querySelectorAll('[data-minimap-card]')
      const miniViewport = doc.querySelector('[data-minimap-viewport]')
      check('minimap-present', minimap && !minimap.hidden)
      check('minimap-cards', miniCards.length === 3, String(miniCards.length))
      check('minimap-viewport', miniViewport && Number(miniViewport.getAttribute('width')) > 0 && Number(miniViewport.getAttribute('height')) > 0)
      check('minimap-red-frame', miniViewport && frame.contentWindow.getComputedStyle(miniViewport).stroke === 'rgb(184, 74, 74)')
      const miniBefore = Number(miniViewport?.getAttribute('x'))
      minimap?.focus()
      minimap?.dispatchEvent(new frame.contentWindow.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      check('minimap-keyboard-pan', Number(doc.querySelector('[data-minimap-viewport]')?.getAttribute('x')) !== miniBefore)
      const toggle = doc.querySelector('[data-testid="minimap-toggle"]')
      check('minimap-toggle-expanded', toggle?.getAttribute('aria-expanded') === 'true')
      toggle?.click()
      check('minimap-collapsed', doc.querySelector('[data-testid="host-minimap"]')?.hidden === true)
      check('minimap-toggle-collapsed', doc.querySelector('[data-testid="minimap-toggle"]')?.getAttribute('aria-expanded') === 'false')
      doc.querySelector('[data-testid="minimap-toggle"]')?.click()
      check('minimap-expanded', doc.querySelector('[data-testid="host-minimap"]')?.hidden === false)
      check('minimap-toggle-expanded-again', doc.querySelector('[data-testid="minimap-toggle"]')?.getAttribute('aria-expanded') === 'true')
      standard.querySelector('.thread-title').click()
      const resultBadge = [...doc.querySelectorAll('[data-action="locate-result"]')][0]
      resultBadge?.click()
      doc.querySelector('[data-testid="map-canvas"]').dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
      send({ type: 'map:update', epoch: snapshot.epoch, revision: 1, snapshot: { ...snapshot, cards: [] } })
      send({ type: 'map:update', epoch: 'old-epoch', revision: 2, snapshot: { ...snapshot, epoch: 'old-epoch', revision: 2, cards: [] } })
    } catch (error) { result.errors.push(String(error?.stack ?? error)) }
    setTimeout(() => {
      try {
        const doc = frame.contentDocument
        check('stale-update-ignored', doc.querySelectorAll('[data-testid="map-card"]').length === 3)
        const miniGraph = doc.querySelector('[data-minimap-graph]')
        check('minimap-survives-rerender', doc.querySelectorAll('[data-minimap-card]').length === 3, JSON.stringify({ count: doc.querySelectorAll('[data-minimap-card]').length, attr: miniGraph?.getAttribute('data-minimap-signature') ?? null, children: miniGraph?.childElementCount ?? -1 }))
        check('locate-message', result.messages.some(message => message.type === 'map:locate' && message.cardId === 'turn:1' && message.sourceNodeId === 'node-1'))
        check('result-locate-message', result.messages.some(message => message.type === 'map:locate' && message.cardId === 'turn:1' && message.runId === 'run-1'))
        check('select-null-message', result.messages.some(message => message.type === 'map:select' && message.cardId === null))
        const replacement = { ...snapshot, revision: 2, cards: [snapshot.cards[0]], edges: [], activePath: ['turn:1'], selectedCardId: 'turn:1', readingCardId: null }
        send({ type: 'map:update', epoch: snapshot.epoch, revision: 2, snapshot: replacement })
      } catch (error) { result.errors.push(String(error?.stack ?? error)) }
      setTimeout(() => {
        try {
          const doc = frame.contentDocument
          check('full-snapshot-replacement', doc.querySelectorAll('[data-testid="map-card"]').length === 1)
          doc.querySelector('[data-action="host-toggle-list"]')?.click()
          setTimeout(() => {
            try {
              check('list-row', frame.contentDocument.querySelectorAll('[data-testid="map-list-row"]').length === 1)
            } catch (error) { result.errors.push(String(error?.stack ?? error)) }
            document.querySelector('#result').textContent = JSON.stringify(result)
            document.title = 'done'
          }, 100)
        } catch (error) {
          result.errors.push(String(error?.stack ?? error))
          document.querySelector('#result').textContent = JSON.stringify(result)
          document.title = 'done'
        }
      }, 150)
    }, 150)
  }, 300)
})
</script></body></html>`

const files = new Map()
for (const name of ['index.html', 'frame.js', 'frame.css', 'protocol.json']) files.set(`${framePath}/${name}`, await readFile(new URL(name, root)))
const requests = []
const server = createServer((req, res) => {
  requests.push(req.url)
  if (req.url === '/harness.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(harness)
    return
  }
  const body = files.get(req.url)
  if (body === undefined) { res.writeHead(404); res.end(); return }
  res.writeHead(200, { 'content-type': req.url.endsWith('.js') ? 'text/javascript' : req.url.endsWith('.css') ? 'text/css' : req.url.endsWith('.json') ? 'application/json' : 'text/html' })
  res.end(body)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const origin = `http://127.0.0.1:${server.address().port}`
const profile = await mkdtemp(join(tmpdir(), 'dsh-synapse-frame-smoke-'))
let child
try {
  child = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--metrics-recording-only', '--no-proxy-server', `--user-data-dir=${profile}`,
    '--virtual-time-budget=5000', '--dump-dom', `${origin}/harness.html`,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  const exit = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => resolve(code))
  })
  assert.equal(exit, 0, `Chrome exited ${exit}: ${stderr.slice(-2000)}`)
  const match = /<pre id="result">([\s\S]*?)<\/pre>/.exec(stdout)
  assert.ok(match, `missing smoke result: ${stdout.slice(-2000)}`)
  const result = JSON.parse(match[1].replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&'))
  assert.deepEqual(result.errors, [])
  for (const check of result.checks) assert.equal(check.ok, true, `${check.name}: ${check.detail}`)
  const allowed = new Set(['/harness.html', `${framePath}/index.html`, `${framePath}/frame.css`, `${framePath}/frame.js`])
  assert.deepEqual([...new Set(requests)].sort(), [...allowed].sort())
  console.log(JSON.stringify({ ok: true, checks: result.checks.length, requests: [...new Set(requests)], messages: result.messages.map(message => message.type) }, null, 2))
} finally {
  child?.kill('SIGTERM')
  await new Promise(resolve => server.close(resolve))
  assert.ok(profile.startsWith(join(tmpdir(), 'dsh-synapse-frame-smoke-')), `refusing to remove unexpected path: ${profile}`)
  assert.equal(basename(profile).startsWith('dsh-synapse-frame-smoke-'), true)
  await rm(profile, { recursive: true, force: true })
}
