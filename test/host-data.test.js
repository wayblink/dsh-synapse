import assert from 'node:assert/strict'
import test from 'node:test'

import {
  HOST_CARD_SIZES,
  HOST_FRAME_VERSION,
  SESSION_MAP_PROTOCOL_VERSION,
  HostCardAdapter,
  HostFrameBridge,
  hostMainTrunk,
  hostMinimapGeometry,
  hostMinimapWorldPoint,
  hostScopedCards,
  hostViewportShowsCard,
  layoutHostCards,
  normalizeSnapshot,
  normalizeViewState,
  renderHostCard,
  renderHostList,
  themeCssVariables,
} from '../host-data.js'

const card = (id, fields = {}) => ({
  id,
  parentId: null,
  sourceNodeId: `node:${id}`,
  responseNodeId: null,
  kind: 'question',
  variant: 'standard',
  title: `问题 ${id}`,
  answerPreview: '',
  createdAt: '2026-12-07T10:00:00.000Z',
  status: 'unanswered',
  latestRunId: null,
  results: [],
  ...fields,
})

const snapshot = (fields = {}) => ({
  version: SESSION_MAP_PROTOCOL_VERSION,
  epoch: 'epoch-a',
  revision: 1,
  session: { id: 'session-a', title: '测试会话' },
  cards: [
    card('turn:1', {
      responseNodeId: 'answer:1',
      answerPreview: '**回答一**',
      status: 'answered',
      latestRunId: 'run-1',
      results: [{ kind: 'chart', runId: 'run-1' }],
    }),
    card('turn:2', {
      parentId: 'turn:1',
      sourceNodeId: 'node:2',
      responseNodeId: 'answer:2',
      kind: 'followup',
      title: '追问二',
      answerPreview: '回答二',
      status: 'running',
      latestRunId: 'run-2',
    }),
    card('turn:side', {
      parentId: 'turn:1',
      sourceNodeId: 'node:side',
      kind: 'side',
      variant: 'side',
      title: '旁问',
      answerPreview: '旧回答',
      errorPreview: '失败原因',
      status: 'failed',
      latestRunId: 'run-side',
    }),
  ],
  edges: [
    { id: 'edge:1', from: 'turn:1', to: 'turn:2', kind: 'dialogue' },
    { id: 'edge:side', from: 'turn:1', to: 'turn:side', kind: 'side' },
  ],
  activePath: ['turn:1', 'turn:2'],
  selectedCardId: 'turn:2',
  readingCardId: 'turn:1',
  ...fields,
})

test('normalizes the versioned snapshot, truncates previews and ignores unknown fields', () => {
  const input = snapshot({
    cards: [card('turn:long', {
      title: '题'.repeat(100),
      answerPreview: '答'.repeat(400),
      errorPreview: '错'.repeat(200),
      unknown: 'drop-me',
    })],
    edges: [],
    activePath: [],
    selectedCardId: null,
    readingCardId: null,
    unknown: 'drop-me-too',
  })
  const normalized = normalizeSnapshot(input)
  assert.equal(normalized.version, 1)
  assert.equal(normalized.cards[0].title.length, 80)
  assert.equal(normalized.cards[0].answerPreview.length, 280)
  assert.equal(normalized.cards[0].errorPreview.length, 140)
  assert.equal(Object.hasOwn(normalized.cards[0], 'unknown'), false)
  assert.equal(Object.hasOwn(normalized, 'unknown'), false)
  assert.throws(() => normalizeSnapshot({ ...input, version: 2 }), /版本|version/i)
})

test('HostCardAdapter maps snapshots directly without thread/message derivation', () => {
  const cards = new HostCardAdapter(snapshot()).adapt()
  assert.deepEqual(cards.map(item => item.id), ['turn:1', 'turn:2', 'turn:side'])
  const first = cards[0]
  assert.equal(first.hostCard, true)
  assert.equal(first.plainText, true)
  assert.equal(first.question, '问题 turn:1')
  assert.equal(first.answer.text, '**回答一**')
  assert.equal(first.sourceNodeId, 'node:turn:1')
  assert.equal(first.responseNodeId, 'answer:1')
  assert.equal(first.latestRunId, 'run-1')
  assert.deepEqual(first.results, [{ kind: 'chart', runId: 'run-1' }])
  assert.equal(first.canContinue, false)
  assert.equal(Object.hasOwn(first, 'questionMessage'), false)
  assert.equal(Object.hasOwn(first, 'turnMessages'), false)
  assert.equal(cards[1].answer.pending, true)
  assert.equal(cards[2].error.text, '失败原因')
  assert.equal(cards[2].status, 'failed')
})

test('standard and side cards use their own fixed dimensions in every layout', () => {
  assert.deepEqual(HOST_CARD_SIZES.standard, { width: 284, height: 220 })
  assert.deepEqual(HOST_CARD_SIZES.side, { width: 250, height: 190 })
  for (const mode of ['vertical', 'horizontal', 'serpentine']) {
    const cards = new HostCardAdapter(snapshot()).adapt()
    layoutHostCards(cards, { mode, viewportWidth: 340, positions: new Map() })
    const byId = new Map(cards.map(item => [item.id, item]))
    assert.equal(byId.get('turn:1').width, 284)
    assert.equal(byId.get('turn:1').height, 220)
    assert.equal(byId.get('turn:side').width, 250)
    assert.equal(byId.get('turn:side').height, 190)
    if (mode === 'vertical') {
      assert.equal(byId.get('turn:2').position.y, byId.get('turn:1').position.y + 220 + 42)
      assert.ok(byId.get('turn:side').position.x > byId.get('turn:1').position.x)
    }
    if (mode === 'horizontal') {
      assert.equal(byId.get('turn:2').position.x, byId.get('turn:1').position.x + 284 + 42)
      assert.ok(byId.get('turn:side').position.y > byId.get('turn:1').position.y)
    }
    if (mode === 'serpentine') {
      assert.equal(byId.get('turn:2').position.x, byId.get('turn:1').position.x)
      assert.equal(byId.get('turn:2').position.y, byId.get('turn:1').position.y + 220 + 42)
    }
  }
})

/**
 * Crossings in a layered tree drawing.
 *
 * Every edge spans exactly one level, so two edges in the same level band can
 * only cross by swapping their left-to-right order between the parent row and
 * the child row. The helper reports the pairs that do, which is the defect the
 * old lane scheme produced (a branch on the far right handing its second child
 * a lane on the far left).
 */
function layoutCrossings(cards, mode) {
  const byId = new Map(cards.map(card => [card.id, card]))
  const depth = new Map()
  const depthOf = id => {
    if (depth.has(id)) return depth.get(id)
    const card = byId.get(id)
    const value = card.parentId !== null && byId.has(card.parentId) ? depthOf(card.parentId) + 1 : 0
    depth.set(id, value)
    return value
  }
  const vertical = mode !== 'horizontal'
  const edges = cards
    .filter(card => card.parentId !== null && byId.has(card.parentId))
    .map(card => {
      const parent = byId.get(card.parentId)
      const parentCross = vertical
        ? parent.position.x + parent.width / 2
        : parent.position.y + parent.height / 2
      const childCross = vertical
        ? card.position.x + card.width / 2
        : card.position.y + card.height / 2
      return { from: parent.id, to: card.id, band: depthOf(parent.id), parentCross, childCross }
    })
  const crossings = []
  for (let index = 0; index < edges.length; index++) {
    for (let other = index + 1; other < edges.length; other++) {
      const left = edges[index]
      const right = edges[other]
      if (left.band !== right.band) continue
      if (Math.sign(left.parentCross - right.parentCross) === 0) continue
      if (Math.sign(left.childCross - right.childCross) === 0) continue
      if (Math.sign(left.parentCross - right.parentCross) !== Math.sign(left.childCross - right.childCross)) {
        crossings.push([`${left.from}->${left.to}`, `${right.from}->${right.to}`])
      }
    }
  }
  return crossings
}

function layoutOf(cards, mode = 'vertical') {
  const adapted = new HostCardAdapter(snapshot({ cards })).adapt()
  layoutHostCards(adapted, { mode, viewportWidth: 900, positions: new Map() })
  return new Map(adapted.map(item => [item.id, item]))
}

test('a branching conversation lays out as a tree with no crossing edges', () => {
  // Three branches off the root, each continuing and then opening a second
  // child. The old lane scheme answered "next free lane" from one global
  // alternating counter, so the third branch's second child landed left of the
  // first branch: an edge across the whole map, which is the reported defect.
  const cards = [
    card('r'),
    card('a1', { parentId: 'r' }), card('b1', { parentId: 'r' }), card('c1', { parentId: 'r' }),
    card('a2', { parentId: 'a1' }), card('b2', { parentId: 'b1' }), card('c2', { parentId: 'c1' }),
    card('a3', { parentId: 'a1' }), card('b3', { parentId: 'b1' }), card('c3', { parentId: 'c1' }),
  ]
  for (const mode of ['vertical', 'horizontal']) {
    const adapted = new HostCardAdapter(snapshot({ cards, activePath: ['r'] })).adapt()
    layoutHostCards(adapted, { mode, viewportWidth: 900, positions: new Map() })
    assert.deepEqual(layoutCrossings(adapted, mode), [], `${mode} 布局出现了交叉连线`)
  }
})

test('a subtree owns a contiguous span and siblings stay in order', () => {
  const cards = [
    card('r'),
    card('a1', { parentId: 'r' }), card('b1', { parentId: 'r' }), card('c1', { parentId: 'r' }),
    card('a2', { parentId: 'a1' }), card('a3', { parentId: 'a1' }),
    card('b2', { parentId: 'b1' }),
    card('c2', { parentId: 'c1' }), card('c3', { parentId: 'c1' }), card('c4', { parentId: 'c1' }),
  ]
  const byId = layoutOf(cards)
  const descendantsOf = id => {
    const found = []
    const pending = [id]
    while (pending.length > 0) {
      const current = pending.pop()
      for (const entry of byId.values()) {
        if (entry.parentId === current && !found.includes(entry.id)) {
          found.push(entry.id)
          pending.push(entry.id)
        }
      }
    }
    return found
  }
  const spanOf = id => {
    const ids = [id, ...descendantsOf(id)]
    const left = Math.min(...ids.map(item => byId.get(item).position.x))
    const right = Math.max(...ids.map(item => byId.get(item).position.x + byId.get(item).width))
    return [left, right]
  }
  // Contiguous: no card of another branch may sit inside a subtree's span. An
  // ancestor is expected to be there — it is centred over its children.
  for (const entry of byId.values()) {
    const inside = new Set([entry.id, ...descendantsOf(entry.id)])
    for (let node = entry; node.parentId !== null; node = byId.get(node.parentId)) inside.add(node.parentId)
    const [left, right] = spanOf(entry.id)
    for (const other of byId.values()) {
      if (inside.has(other.id)) continue
      const otherLeft = other.position.x
      const otherRight = other.position.x + other.width
      assert.ok(
        otherRight <= left || otherLeft >= right,
        `${other.id} 落在 ${entry.id} 的子空间里`,
      )
    }
  }
  // Ordered: the three branches keep their declaration order, left to right.
  const spans = ['a1', 'b1', 'c1'].map(spanOf)
  assert.ok(spans[0][1] < spans[1][0], 'a 和 b 的子空间重叠')
  assert.ok(spans[1][1] < spans[2][0], 'b 和 c 的子空间重叠')
  // A single-child chain is a straight column, so the main line reads as one.
  assert.equal(byId.get('b2').position.x, byId.get('b1').position.x)
})

test('a level lines up: every card at the same depth shares one row', () => {
  const cards = [
    card('r'),
    card('a1', { parentId: 'r' }), card('b1', { parentId: 'r' }),
    card('a2', { parentId: 'a1', variant: 'side' }), card('b2', { parentId: 'b1' }),
    card('a3', { parentId: 'a2' }),
  ]
  const byId = layoutOf(cards)
  const y = id => byId.get(id).position.y
  assert.equal(y('r'), 82)
  assert.equal(y('a1'), y('b1'))
  assert.equal(y('a2'), y('b2'))
  // The row is as tall as the tallest card in it, so a side card does not let
  // the next level drift upward into it.
  assert.equal(y('a3'), y('a2') + 220 + 42)
  const xs = [...byId.values()].map(item => item.position.x)
  const ys = [...byId.values()].map(item => item.position.y)
  for (const cardEntry of byId.values()) {
    for (const other of byId.values()) {
      if (cardEntry.id === other.id) continue
      const overlapX = Math.min(cardEntry.position.x + cardEntry.width, other.position.x + other.width) - Math.max(cardEntry.position.x, other.position.x)
      const overlapY = Math.min(cardEntry.position.y + cardEntry.height, other.position.y + other.height) - Math.max(cardEntry.position.y, other.position.y)
      assert.ok(overlapX <= 0 || overlapY <= 0, `${cardEntry.id} 与 ${other.id} 重叠`)
    }
  }
  assert.ok(Math.min(...xs) >= 0 && Math.min(...ys) >= 0)
})

test('the root sits between its children instead of being pushed onto one lane', () => {
  const cards = [
    card('r'),
    card('b1', { parentId: 'r' }), card('b2', { parentId: 'r' }),
    card('deep1', { parentId: 'r', kind: 'followup' }), card('deep2', { parentId: 'deep1', kind: 'followup' }),
  ]
  const vertical = layoutOf(cards)
  const position = id => vertical.get(id).position
  // Leaves in DFS order: b1, b2, deep2 at columns 0, 1, 2.
  assert.deepEqual(position('b1'), { x: 86, y: 344 })
  assert.deepEqual(position('b2'), { x: 412, y: 344 })
  assert.deepEqual(position('deep2'), { x: 738, y: 606 })
  // The root and the branch node are centred over their own subtrees, so no
  // edge has to travel past a sibling to reach its child.
  assert.deepEqual(position('r'), { x: 412, y: 82 })
  assert.deepEqual(position('deep1'), { x: 738, y: 344 })

  const adapted = new HostCardAdapter(snapshot({ cards })).adapt()
  layoutHostCards(adapted, { mode: 'horizontal', viewportWidth: 400, positions: new Map() })
  const horizontal = new Map(adapted.map(item => [item.id, item]))
  const hPosition = id => horizontal.get(id).position
  assert.deepEqual(hPosition('r'), { x: 86, y: 344 })
  assert.deepEqual(hPosition('b1'), { x: 412, y: 82 })
  assert.deepEqual(hPosition('b2'), { x: 412, y: 344 })
  assert.deepEqual(hPosition('deep1'), { x: 412, y: 606 })
  assert.deepEqual(hPosition('deep2'), { x: 738, y: 606 })
})

test('a parent loop still gets a card instead of vanishing from the map', () => {
  const cards = [
    card('r'),
    card('a', { parentId: 'b' }),
    card('b', { parentId: 'a' }),
  ]
  const byId = layoutOf(cards)
  assert.equal(byId.size, 3)
  for (const entry of byId.values()) {
    assert.ok(Number.isFinite(entry.position.x) && Number.isFinite(entry.position.y))
  }
})

test('serpentine lays the trunk out before any branch', () => {
  const cards = [
    card('r'),
    card('b1', { parentId: 'r' }),
    card('b2', { parentId: 'r' }),
    card('deep1', { parentId: 'r', kind: 'followup' }),
    card('deep2', { parentId: 'deep1', kind: 'followup' }),
  ]
  const adapted = new HostCardAdapter(snapshot({ cards })).adapt()
  layoutHostCards(adapted, { mode: 'serpentine', viewportWidth: 340, positions: new Map() })
  const position = id => adapted.find(item => item.id === id).position
  assert.deepEqual(['r', 'deep1', 'deep2', 'b1', 'b2'].map(id => position(id).y), [82, 344, 606, 868, 1130])
})

test('a camera that frames no card is detected so the map can reopen on a card', () => {
  const cards = layoutOf([card('r'), card('a', { parentId: 'r' })])
  const list = [...cards.values()]
  const viewport = { width: 800, height: 600 }
  // Centred on the root card: the map shows something.
  const root = cards.get('r').position
  assert.equal(
    hostViewportShowsCard(list, { x: 400 - root.x - 142, y: 300 - root.y - 110, zoom: 1 }, viewport),
    true,
  )
  // The layout moved (new branch, other mode, newer frame) and the saved camera
  // now points at empty canvas: the caller must re-centre instead of showing it.
  assert.equal(hostViewportShowsCard(list, { x: -40_000, y: -40_000, zoom: 1 }, viewport), false)
  // An unmeasurable pane or an unreadable camera answers false; the host checks
  // the pane size before acting on it.
  assert.equal(hostViewportShowsCard(list, { x: 0, y: 0, zoom: 1 }, { width: 0, height: 600 }), false)
  assert.equal(hostViewportShowsCard(list, { x: NaN, y: 0, zoom: 1 }, viewport), false)
  assert.equal(hostViewportShowsCard([], { x: 0, y: 0, zoom: 1 }, viewport), false)
})

test('manual positions are keyed by stable card id and survive a complete snapshot replacement', () => {
  const positions = new Map([['turn:1', { x: 1200, y: 900 }]])
  const first = new HostCardAdapter(snapshot()).adapt()
  layoutHostCards(first, { mode: 'vertical', viewportWidth: 400, positions })
  assert.deepEqual(first[0].position, { x: 1200, y: 900 })
  assert.equal(first[0].positionLocked, true)
  const updated = snapshot({
    revision: 2,
    cards: [...snapshot().cards, card('turn:3', { parentId: 'turn:2', title: '新增' })],
  })
  const second = new HostCardAdapter(updated).adapt()
  layoutHostCards(second, { mode: 'vertical', viewportWidth: 400, positions })
  assert.deepEqual(second[0].position, { x: 1200, y: 900 })
  assert.equal(second[0].id, first[0].id)
})

test('branch scope keeps the active ancestor chain and only descendants of its endpoint', () => {
  const cards = new HostCardAdapter(snapshot()).adapt()
  const branch = hostScopedCards(cards, snapshot(), 'branch')
  assert.deepEqual(branch.map(item => item.id), ['turn:1', 'turn:2'])
  assert.deepEqual(hostScopedCards(cards, snapshot(), 'session').map(item => item.id), ['turn:1', 'turn:2', 'turn:side'])
})

test('host card and list renderers emit escaped plain text and stable selectors', () => {
  const cards = new HostCardAdapter(snapshot({
    cards: [card('turn:<x>', {
      title: '<script>alert(1)</script>',
      answerPreview: '**不是 Markdown** <img src=x onerror=alert(1)>',
      status: 'answered',
      responseNodeId: 'answer:x',
      results: [{ kind: 'diagram', runId: 'run:x' }],
    })],
    edges: [],
    activePath: ['turn:<x>'],
    selectedCardId: 'turn:<x>',
    readingCardId: null,
  })).adapt()
  const graph = { childCounts: new Map([['turn:<x>', 0]]) }
  const html = renderHostCard(cards[0], graph, {
    overview: false,
    selectedId: 'turn:<x>',
    activePath: new Set(['turn:<x>']),
    readingCardId: null,
    collapsedIds: new Set(),
  })
  assert.match(html, /data-card-id="turn:&lt;x&gt;"/)
  assert.match(html, /data-testid="map-card"/)
  assert.match(html, /data-host-card="true"/)
  assert.match(html, /\*\*不是 Markdown\*\*/)
  assert.doesNotMatch(html, /<script>|<img|<strong>\*\*不是 Markdown/)
  assert.match(html, /data-action="locate-result"/)
  assert.match(html, /data-run="run:x"/)
  assert.doesNotMatch(html, /data-action="open-branch"|data-action="open-continue"|data-action="create-session"/)
  const list = renderHostList(cards, snapshot(), new Set())
  assert.match(list, /data-testid="map-list-row"/)
  assert.match(list, /data-card-id="turn:&lt;x&gt;"/)
  assert.doesNotMatch(list, /<script>|<img/)
})

test('visualization results use the civil-facing Chinese badge label', () => {
  const cards = new HostCardAdapter(snapshot({
    cards: [card('turn:viz', {
      answerPreview: '回答',
      status: 'answered',
      results: [{ kind: 'visualization', runId: 'run:viz' }],
    })],
    edges: [],
    activePath: ['turn:viz'],
    selectedCardId: null,
    readingCardId: null,
  })).adapt()
  const html = renderHostCard(cards[0], { childCounts: new Map() })
  assert.match(html, />图表<\/button>/)
  assert.doesNotMatch(html, />visualization<\/button>/)
  assert.match(html, /data-run="run:viz"/)
})

test('view state schema validates camera, positions and enum values', () => {
  const restored = normalizeViewState({
    version: 1,
    camera: { x: 10, y: -20, zoom: 99 },
    positions: { 'turn:1': { x: 1, y: 2 }, bad: { x: NaN, y: 3 }, '__proto__': { x: 4, y: 5 } },
    collapsedIds: ['turn:1', 'turn:1', 3],
    selectedCardId: 'turn:1',
    scopeMode: 'branch',
    layoutMode: 'horizontal',
    listMode: true,
    unknown: 'drop',
  })
  assert.equal(restored.version, 1)
  assert.deepEqual(restored.camera, { x: 10, y: -20, zoom: 4 })
  assert.deepEqual(restored.positions, { 'turn:1': { x: 1, y: 2 } })
  assert.deepEqual(restored.collapsedIds, ['turn:1'])
  assert.equal(restored.scopeMode, 'branch')
  assert.equal(restored.layoutMode, 'horizontal')
  assert.equal(restored.listMode, true)
  assert.equal(Object.hasOwn(restored, 'unknown'), false)
  assert.deepEqual(normalizeViewState(null).camera, { x: 0, y: 0, zoom: 1 })
})

test('theme tokens map civil names to frame variables and reject network-bearing values', () => {
  const mapped = themeCssVariables({
    '--page': '#fafafa',
    '--panel-solid': '#ffffff',
    '--accent': '#166534',
    '--font-sans': 'system-ui, sans-serif',
    '--border': 'url(https://evil.test/pixel)',
  }, true)
  assert.equal(mapped['--map-page'], '#fafafa')
  assert.equal(mapped['--map-panel'], '#ffffff')
  assert.equal(mapped['--map-accent'], '#166534')
  assert.equal(mapped['--map-font-sans'], 'system-ui, sans-serif')
  assert.equal(mapped['--map-color-scheme'], 'dark')
  assert.equal(Object.hasOwn(mapped, '--map-border'), false)
})

function bridgeHarness() {
  const posted = []
  const listeners = new Set()
  const timers = new Map()
  let nextTimer = 1
  const parent = { postMessage: (message, targetOrigin) => posted.push({ message: structuredClone(message), targetOrigin }) }
  const window = {
    parent,
    location: { origin: 'https://app.example.test' },
    addEventListener: (type, listener) => { if (type === 'message') listeners.add(listener) },
    removeEventListener: (type, listener) => { if (type === 'message') listeners.delete(listener) },
    setTimeout: callback => { const id = nextTimer++; timers.set(id, callback); return id },
    clearTimeout: id => timers.delete(id),
  }
  const calls = { init: [], update: [], theme: [], restore: [], command: [], fatal: [] }
  const viewState = normalizeViewState({ camera: { x: 5, y: 6, zoom: 1.25 } })
  const bridge = new HostFrameBridge({
    window,
    getViewState: () => viewState,
    onInit: value => calls.init.push(value),
    onUpdate: value => calls.update.push(value),
    onTheme: value => calls.theme.push(value),
    onRestoreView: value => calls.restore.push(value),
    onCommand: value => calls.command.push(value),
    onFatalError: value => calls.fatal.push(value),
  })
  bridge.start()
  const deliver = (data, fields = {}) => {
    const event = { source: parent, origin: window.location.origin, data, ...fields }
    return bridge.handleMessage(event)
  }
  const flushTimers = () => {
    const pending = [...timers.values()]
    timers.clear()
    for (const callback of pending) callback()
  }
  return { bridge, calls, posted, deliver, flushTimers, viewState }
}

test('ready/init handshake sends only ready first and accepts one init', () => {
  const h = bridgeHarness()
  assert.deepEqual(h.posted.map(item => item.message.type), ['map:ready'])
  assert.equal(h.posted[0].message.protocolVersion, SESSION_MAP_PROTOCOL_VERSION)
  assert.equal(h.posted[0].targetOrigin, 'https://app.example.test')
  assert.equal(h.deliver({ type: 'map:init', protocolVersion: 1, epoch: 'epoch-a', revision: 1, snapshot: snapshot() }), true)
  assert.equal(h.calls.init.length, 1)
  assert.equal(h.bridge.epoch, 'epoch-a')
  assert.equal(h.bridge.revision, 1)
  h.deliver({ type: 'map:init', protocolVersion: 1, epoch: 'epoch-b', revision: 0, snapshot: snapshot({ epoch: 'epoch-b', revision: 0 }) })
  assert.equal(h.calls.init.length, 1)
})

test('frame rejects messages from a non-parent source or a different origin', () => {
  const h = bridgeHarness()
  assert.equal(h.deliver({ type: 'map:init', epoch: 'epoch-a', revision: 1, snapshot: snapshot() }, { source: {} }), false)
  assert.equal(h.deliver({ type: 'map:init', epoch: 'epoch-a', revision: 1, snapshot: snapshot() }, { origin: 'https://evil.example.test' }), false)
  assert.equal(h.calls.init.length, 0)
})

test('updates require the current epoch and a strictly newer revision, and replace the full snapshot', () => {
  const h = bridgeHarness()
  h.deliver({ type: 'map:init', protocolVersion: 1, epoch: 'epoch-a', revision: 2, snapshot: snapshot({ revision: 2 }) })
  h.deliver({ type: 'map:update', epoch: 'epoch-a', revision: 2, snapshot: snapshot({ revision: 2, cards: [] }) })
  h.deliver({ type: 'map:update', epoch: 'epoch-a', revision: 1, snapshot: snapshot({ revision: 1, cards: [] }) })
  h.deliver({ type: 'map:update', epoch: 'old-epoch', revision: 3, snapshot: snapshot({ epoch: 'old-epoch', revision: 3, cards: [] }) })
  assert.equal(h.calls.update.length, 0)
  h.deliver({ type: 'map:update', epoch: 'epoch-a', revision: 3, snapshot: snapshot({ revision: 3, cards: [card('turn:only')], edges: [], activePath: ['turn:only'], selectedCardId: null, readingCardId: null }) })
  assert.equal(h.calls.update.length, 1)
  assert.equal(h.bridge.revision, 3)
  assert.deepEqual(h.calls.update[0].cards.map(item => item.id), ['turn:only'])
})

test('pre-init theme is applied and pre-init update is replayed after init', () => {
  const h = bridgeHarness()
  h.deliver({ type: 'map:theme', tokens: { '--page': '#000000' }, dark: true, reducedMotion: true })
  assert.equal(h.calls.theme.length, 1)
  h.deliver({ type: 'map:update', epoch: 'epoch-a', revision: 2, snapshot: snapshot({ revision: 2 }) })
  assert.equal(h.calls.update.length, 0)
  h.deliver({ type: 'map:init', protocolVersion: 1, epoch: 'epoch-a', revision: 1, snapshot: snapshot() })
  assert.equal(h.calls.update.length, 1)
  assert.equal(h.bridge.revision, 2)
})

test('locate, select, view-changed and error messages carry the epoch and exact origin', () => {
  const h = bridgeHarness()
  h.deliver({ type: 'map:init', protocolVersion: 1, epoch: 'epoch-a', revision: 1, snapshot: snapshot() })
  h.posted.length = 0
  h.bridge.locate({ id: 'turn:1', sourceNodeId: 'node:1', responseNodeId: 'answer:1' }, 'run:1')
  h.bridge.select(null)
  h.bridge.viewChanged(h.viewState)
  h.flushTimers()
  h.bridge.reportError('probe', 'safe message')
  assert.deepEqual(h.posted.map(item => item.message.type), ['map:locate', 'map:select', 'map:view-changed', 'map:error'])
  assert.deepEqual(h.posted[0].message, {
    source: 'dsh-synapse',
    type: 'map:locate',
    protocolVersion: 1,
    epoch: 'epoch-a',
    cardId: 'turn:1',
    sourceNodeId: 'node:1',
    runId: 'run:1',
  })
  assert.equal(h.posted[1].message.cardId, null)
  assert.deepEqual(h.posted[2].message.viewState, h.viewState)
  assert.equal(h.posted[3].message.code, 'probe')
  assert.equal(h.posted[3].message.message, 'safe message')
  assert.ok(h.posted.every(item => item.targetOrigin === 'https://app.example.test'))
})

test('restore-view and commands are epoch-scoped; protocol mismatch is visible and non-fatal', () => {
  const h = bridgeHarness()
  h.deliver({ type: 'map:init', protocolVersion: 1, epoch: 'epoch-a', revision: 1, snapshot: snapshot() })
  h.deliver({ type: 'map:restore-view', epoch: 'old', viewState: {} })
  h.deliver({ type: 'map:command', epoch: 'old', type: 'fit', payload: {} })
  assert.equal(h.calls.restore.length, 0)
  assert.equal(h.calls.command.length, 0)
  h.deliver({ type: 'map:restore-view', epoch: 'epoch-a', viewState: { camera: { x: 1, y: 2, zoom: 1 } } })
  h.deliver({ type: 'map:command', epoch: 'epoch-a', command: 'focus-card', payload: { cardId: 'turn:1' } })
  assert.equal(h.calls.restore.length, 1)
  assert.deepEqual(h.calls.command[0], { type: 'focus-card', payload: { cardId: 'turn:1' } })
  h.deliver({ type: 'map:init', protocolVersion: 99, epoch: 'epoch-a', revision: 2, snapshot: snapshot() })
  assert.equal(h.calls.fatal.length, 1)
  assert.match(h.calls.fatal[0], /版本/)
  assert.equal(h.posted.at(-1).message.type, 'map:error')
})

test('host minimap geometry fits the whole graph and tracks the world viewport', () => {
  const cards = [
    { id: 'a', position: { x: 0, y: 0 }, width: 284, height: 220 },
    { id: 'b', position: { x: 400, y: 0 }, width: 284, height: 220 },
  ]
  const geometry = hostMinimapGeometry(cards, { width: 420, height: 220 }, { x: -100, y: -50, zoom: 2 }, { width: 180, height: 120, padding: 8 })
  assert.ok(geometry)
  assert.equal(geometry.cards.length, 2)
  for (const card of geometry.cards) {
    assert.ok(card.x >= 0 && card.y >= 0)
    assert.ok(card.x + card.width <= 180.001)
    assert.ok(card.y + card.height <= 120.001)
  }
  assert.ok(geometry.viewport.width > 0 && geometry.viewport.height > 0)
  const world = hostMinimapWorldPoint(geometry, geometry.viewport.x + geometry.viewport.width / 2, geometry.viewport.y + geometry.viewport.height / 2)
  assert.ok(Math.abs(world.x - 155) < 0.001)
  assert.ok(Math.abs(world.y - 80) < 0.001)
  assert.equal(hostMinimapGeometry([], { width: 420, height: 720 }, { x: 0, y: 0, zoom: 1 }), null)
})

test('host minimap clamps an off-screen viewport to the visible edge', () => {
  const cards = [{ id: 'a', position: { x: 0, y: 0 }, width: 284, height: 220 }]
  const geometry = hostMinimapGeometry(cards, { width: 420, height: 720 }, { x: 5000, y: 5000, zoom: 1 }, { width: 180, height: 120, padding: 8 })
  assert.ok(geometry)
  assert.ok(geometry.viewport.x >= 0 && geometry.viewport.y >= 0)
  assert.ok(geometry.viewport.x + geometry.viewport.width <= 180.001)
  assert.ok(geometry.viewport.y + geometry.viewport.height <= 120.001)
})

test('exports a stable host frame version for asset synchronization', () => {
  assert.equal(HOST_FRAME_VERSION, '0.6.0-host.2')
})
