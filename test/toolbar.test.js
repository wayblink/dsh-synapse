import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const source = await readFile(new URL('../app.js', import.meta.url), 'utf8')
const snippet = (from, to) => {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start + from.length)
  assert.ok(start >= 0 && end > start, `missing source boundary: ${from}`)
  return source.slice(start, end)
}

function toolbarContext(state = {}) {
  const calls = { persisted: [], focused: [], rendered: 0, errors: [], settings: 0 }
  const context = vm.createContext({
    state: {
      zoom: 1, layoutMode: 'serpentine', scopeMode: 'conversation', focusedThreadId: 'thread-a', activeId: 'thread-a',
      workspace: { title: 'airflow', threads: [{ id: 'thread-a' }] }, draft: null, canvasCards: [], selectedCardId: null,
      ...state,
    },
    SCOPE_MODES: ['conversation', 'workspace'],
    escapeHtml: value => String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character])),
    threadListTitle: thread => thread.title ?? thread.id,
    activeCanvasMenu: null,
    persistScopeMode: mode => calls.persisted.push(mode),
    setCanvasFocus: id => { calls.focused.push(id); context.state.focusedThreadId = id; return true },
    setError: error => calls.errors.push(String(error)),
    render: () => { calls.rendered++ },
    openSettings: () => { calls.settings++ },
    zoomCanvasAtCenter() {}, fitCanvasCards() {}, focusActiveCard() {}, openShortcutHelp() {},
    resetCardPositions() {}, resetCanvasCamera() {},
  })
  vm.runInContext([
    snippet('function canvasScopeControls(', 'function renderCanvas('),
    snippet('function canvasMenuOptions(', 'function canvasMenuScope('),
    snippet('function performCanvasAction(', 'function openCanvasMenu('),
  ].join('\n'), context)
  return { context, calls }
}

test('the dock toolbar exposes one primary new-session action and moves settings into overflow', () => {
  const { context } = toolbarContext()
  const actions = context.embeddedToolButtons()
  assert.match(actions, /class="[^"]*new-session-button/)
  assert.match(actions, /data-action="create-session"/)
  assert.match(actions, /<span>新会话<\/span>/)
  assert.doesNotMatch(actions, /data-action="open-settings"/)
})

test('the select and pan mode buttons are removed from the canvas controls', () => {
  const { context } = toolbarContext()
  const controls = context.canvasBottomControls()
  assert.doesNotMatch(controls, /data-canvas-tool/)
  assert.doesNotMatch(controls, /canvas-tool-controls/)
})

test('the overflow button draws visible dots instead of an empty strokeless SVG', () => {
  const { context } = toolbarContext()
  const more = context.canvasMoreButton()
  assert.match(more, /data-canvas-menu="more"/)
  assert.match(more, /M3 8h\.01M8 8h\.01M13 8h\.01/)
  assert.doesNotMatch(more, /<circle[^>]*r="\.8"/)
})

test('layout choices are icon buttons with an explicit pressed state', () => {
  const { context } = toolbarContext()
  const control = context.layoutSwitch()
  assert.equal((control.match(/data-action="set-layout"/g) ?? []).length, 3)
  assert.equal((control.match(/<svg/g) ?? []).length, 3)
  assert.match(control, /data-layout="vertical"[^>]*aria-pressed="false"/)
  assert.match(control, /data-layout="horizontal"[^>]*aria-pressed="false"/)
  assert.match(control, /data-layout="serpentine"[^>]*aria-pressed="true"/)
})

test('the scope control is a compact menu that names the current scope', () => {
  const { context } = toolbarContext()
  const focused = context.scopeMenuButton()
  assert.match(focused, /data-canvas-menu="scope"/)
  assert.match(focused, /显示范围：当前会话/)
  assert.match(focused, /当前会话/)

  context.state.focusedThreadId = null
  context.state.scopeMode = 'workspace'
  const workspace = context.scopeMenuButton()
  assert.match(workspace, /显示范围：整个工作区/)
  assert.match(workspace, /整个工作区/)
})

test('locate is labelled in text so it cannot be mistaken for the select cursor', () => {
  const { context } = toolbarContext()
  const controls = context.canvasViewControls()
  assert.match(controls, /data-action="focus-active"/)
  assert.match(controls, /<span>定位<\/span>/)
})

test('the context label is plain ellipsized text, not another boxed control', () => {
  const { context } = toolbarContext({ workspace: { title: 'airflow', threads: [{ id: 'thread-a', title: '安装 dsh-synapse 插件' }] } })
  const label = context.canvasContextLabel()
  assert.match(label, /class="canvas-context-label"/)
  assert.match(label, /安装 dsh-synapse 插件/)
  assert.doesNotMatch(label, /聚焦：/)
  assert.doesNotMatch(label, /<button/)
})

test('scope menu options expose the two scopes with the active one checked', () => {
  const { context } = toolbarContext()
  let options = context.canvasMenuOptions('scope')
  assert.deepEqual(Array.from(options, option => option.action), ['scope-conversation', 'scope-workspace'])
  assert.equal(options[0].checked, true)
  assert.equal(options[1].checked, false)

  context.state.focusedThreadId = null
  options = context.canvasMenuOptions('scope')
  assert.equal(options[0].checked, false)
  assert.equal(options[1].checked, true)
})

test('the overflow menu keeps view actions and settings reachable', () => {
  const { context } = toolbarContext()
  const options = context.canvasMenuOptions('more')
  assert.deepEqual(Array.from(options, option => option.action), ['fit-canvas', 'layout', 'shortcut-help', 'separator', 'open-settings'])
  assert.equal(options.filter(option => option.action === 'open-settings').length, 1)
})

test('menu actions apply the scope and open settings through the shared action path', () => {
  const { context, calls } = toolbarContext()
  assert.equal(context.performCanvasAction('scope-workspace'), true)
  assert.deepEqual(calls.persisted, ['workspace'])
  assert.deepEqual(calls.focused, [null])
  assert.equal(calls.rendered, 1)

  assert.equal(context.performCanvasAction('scope-conversation'), true)
  assert.deepEqual(calls.persisted, ['workspace', 'conversation'])
  assert.deepEqual(calls.focused, [null, 'thread-a'])

  assert.equal(context.performCanvasAction('open-settings'), true)
  assert.equal(calls.settings, 1)
})

test('scope changes are blocked while a draft is open', () => {
  const { context, calls } = toolbarContext({ draft: { kind: 'continue', text: '未发送' } })
  assert.equal(context.performCanvasAction('scope-workspace'), false)
  assert.deepEqual(calls.persisted, [])
  assert.deepEqual(calls.focused, [])
  assert.match(calls.errors[0], /请先完成或取消/)
})
