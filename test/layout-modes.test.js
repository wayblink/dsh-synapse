import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

/**
 * Position assertions for the three canvas arrangements. Only the geometry is
 * under test: `placeConversationCards` is replaced by an identity stub so the
 * natural coordinates the layout computes are what the assertions read.
 */
const source = await readFile(new URL('../app.js', import.meta.url), 'utf8')
const layoutSource = (() => {
  const start = source.indexOf('function layoutConversationGraph(')
  const end = source.indexOf('function conversationCards(', start)
  assert.ok(start >= 0 && end > start, 'missing layoutConversationGraph source')
  return source.slice(start, end)
})()
const metricsSource = (() => {
  const start = source.indexOf('function serpentineMetrics(')
  const end = source.indexOf('function canvasViewportWidth(', start)
  assert.ok(start >= 0 && end > start, 'missing serpentineMetrics source')
  return source.slice(start, end)
})()

/**
 * Build the two-thread fixture: A has three turns, B forks from A's second.
 * @returns the card and thread lists the layout reads.
 */
function fixture() {
  const card = (id, dshThreadId, turnIndex, parentId) => ({
    id, dshThreadId, turnIndex, parentId, positionLocked: false, position: { x: 0, y: 0 },
  })
  const cards = [
    card('a0', 'thread-a', 0, null),
    card('a1', 'thread-a', 1, 'a0'),
    card('a2', 'thread-a', 2, 'a1'),
    card('b0', 'thread-b', 0, 'a1'),
    card('b1', 'thread-b', 1, 'b0'),
  ]
  const threads = [
    { id: 'thread-a', parentId: null },
    { id: 'thread-b', parentId: 'thread-a' },
  ]
  return { cards, threads }
}

/**
 * Run the real layout function for one mode.
 * @param mode - vertical, horizontal or serpentine.
 * @param width - viewport width the serpentine grid wraps at.
 * @returns card id to world position.
 */
function layout(mode, width = 760) {
  const { cards, threads } = fixture()
  const context = vm.createContext({
    state: { layoutMode: mode },
    CARD_WIDTH: 310,
    CARD_HEIGHT: 276,
    CARD_GAP_X: 42,
    CARD_GAP_Y: 42,
    canvasViewportWidth: () => width,
    placeConversationCards: list => list,
  })
  vm.runInContext(metricsSource + '\n' + layoutSource, context)
  context.layoutConversationGraph(cards, threads)
  return new Map(cards.map(item => [item.id, { x: item.position.x, y: item.position.y }]))
}

test('vertical stacks each turn below the previous one and puts branches in their own column', () => {
  const positions = layout('vertical')
  assert.deepEqual(positions.get('a0'), { x: 86, y: 82 })
  assert.deepEqual(positions.get('a1'), { x: 86, y: 400 })
  assert.deepEqual(positions.get('a2'), { x: 86, y: 718 })
  // The fork starts one row below its anchor, one column to the right.
  assert.deepEqual(positions.get('b0'), { x: 438, y: 718 })
  assert.deepEqual(positions.get('b1'), { x: 438, y: 1036 })
})

test('horizontal keeps the shipped rightward chain and stacks branches by lane', () => {
  const positions = layout('horizontal')
  assert.deepEqual(positions.get('a0'), { x: 86, y: 82 })
  assert.deepEqual(positions.get('a1'), { x: 451, y: 82 })
  assert.deepEqual(positions.get('a2'), { x: 816, y: 82 })
  assert.deepEqual(positions.get('b0'), { x: 816, y: 400 })
  assert.deepEqual(positions.get('b1'), { x: 1181, y: 400 })
})

test('serpentine wraps at the pane width and runs every other row right to left', () => {
  const positions = layout('serpentine', 760)
  // 760px fits two 310px cards (24 + 310 + 28 + 310 + 24).
  assert.deepEqual(positions.get('a0'), { x: 24, y: 82 })
  assert.deepEqual(positions.get('a1'), { x: 362, y: 82 })
  // Row 1 is reversed: the third card sits on the right, the fourth on the left.
  assert.deepEqual(positions.get('a2'), { x: 362, y: 400 })
  assert.deepEqual(positions.get('b0'), { x: 24, y: 400 })
  assert.deepEqual(positions.get('b1'), { x: 24, y: 718 })
})

test('serpentine falls back to a single column on a narrow pane', () => {
  const positions = layout('serpentine', 340)
  assert.deepEqual(positions.get('a0'), { x: 24, y: 82 })
  assert.deepEqual(positions.get('a1'), { x: 24, y: 400 })
  assert.deepEqual(positions.get('b0'), { x: 24, y: 1036 })
})

test('serpentine takes more columns as the pane widens', () => {
  const positions = layout('serpentine', 1000)
  // 1000px fits three 310px cards (24 + 3*310 + 2*28 + 24 = 1034 before zoom).
  assert.deepEqual(positions.get('a0'), { x: 24, y: 82 })
  assert.deepEqual(positions.get('a1'), { x: 362, y: 82 })
  assert.deepEqual(positions.get('a2'), { x: 700, y: 82 })
  // Row 1 runs right to left: the first card of the row takes the right column.
  assert.deepEqual(positions.get('b0'), { x: 700, y: 400 })
  assert.deepEqual(positions.get('b1'), { x: 362, y: 400 })
})

test('serpentine zoom fills the pane width instead of leaving it half empty', () => {
  const context = vm.createContext({ CARD_WIDTH: 310 })
  vm.runInContext(metricsSource, context)
  for (const [width, columns] of [[500, 1], [760, 2], [1000, 3], [1440, 4]]) {
    const metrics = context.serpentineMetrics(width)
    assert.equal(metrics.columns, columns, `columns at ${width}px`)
    const contentWidth = columns * 310 + (columns - 1) * metrics.gapX
    const painted = contentWidth * metrics.zoom
    const available = width - metrics.margin * 2
    assert.ok(Math.abs(painted - available) < 1e-6 || metrics.zoom === 1.5,
      `pane ${width}px: ${painted}px painted for ${available}px available`)
  }
})

test('the map scope preference defaults to the current conversation and persists', () => {
  const store = new Map()
  const context = vm.createContext({
    localStorage: {
      getItem: key => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { store.set(key, value) },
    },
  })
  const start = source.indexOf('const SCOPE_MODE_KEY')
  const end = source.indexOf('const readLayoutMode', start)
  assert.ok(start >= 0 && end > start, 'missing scope-mode source')
  vm.runInContext(`${source.slice(start, end)}\nglobalThis.__scope = { readScopeMode, persistScopeMode }`, context)
  assert.equal(context.__scope.readScopeMode(), 'conversation')
  context.__scope.persistScopeMode('workspace')
  assert.equal(store.get('dsh-synapse:scope-mode:v1'), 'workspace')
  assert.equal(context.__scope.readScopeMode(), 'workspace')
  store.set('dsh-synapse:scope-mode:v1', 'nonsense')
  assert.equal(context.__scope.readScopeMode(), 'conversation')
})
