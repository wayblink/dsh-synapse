// Host-neutral session-map protocol and adapter. This module is included only
// by the standalone host-data frame; the DSH page keeps its original assets.
globalThis.__SYNAPSE_HOST_DATA__ = true
export const SESSION_MAP_PROTOCOL_VERSION = 1
export const HOST_FRAME_VERSION = '0.6.0-host.2'
export const HOST_CARD_SIZES = Object.freeze({
  standard: Object.freeze({ width: 284, height: 220 }),
  side: Object.freeze({ width: 250, height: 190 }),
})

const CARD_GAP_X = 42
const CARD_GAP_Y = 42
const CARD_MARGIN_X = 86
const CARD_MARGIN_Y = 82
const STATUSES = new Set(['answered', 'running', 'waiting_input', 'failed', 'cancelled', 'unanswered'])
const CARD_KINDS = new Set(['question', 'followup', 'side'])
const VARIANTS = new Set(['standard', 'side'])
const EDGE_KINDS = new Set(['dialogue', 'branch', 'side'])
const LAYOUT_MODES = new Set(['vertical', 'horizontal', 'serpentine'])
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isText = value => typeof value === 'string'
const nonEmpty = value => isText(value) && value.length > 0
const finite = value => typeof value === 'number' && Number.isFinite(value)
const clip = (value, limit) => String(value ?? '').slice(0, limit)

function protocolError(code, message) {
  return Object.assign(new Error(message), { code })
}

function requireText(value, field, { allowEmpty = true } = {}) {
  if (!isText(value) || (!allowEmpty && value.length === 0)) {
    throw protocolError('invalid_snapshot', `地图快照字段 ${field} 无效`)
  }
  return value
}

function nullableText(value, field) {
  if (value === null) return null
  return requireText(value, field, { allowEmpty: false })
}

export function normalizeSnapshot(input) {
  if (!isRecord(input)) throw protocolError('invalid_snapshot', '地图快照必须是对象')
  if (input.version !== SESSION_MAP_PROTOCOL_VERSION) {
    throw protocolError('unsupported_version', '地图版本需要更新')
  }
  const epoch = requireText(input.epoch, 'epoch', { allowEmpty: false })
  if (!Number.isSafeInteger(input.revision) || input.revision < 0) {
    throw protocolError('invalid_snapshot', '地图快照 revision 必须是非负整数')
  }
  if (!isRecord(input.session)) throw protocolError('invalid_snapshot', '地图快照缺少 session')
  const session = {
    id: requireText(input.session.id, 'session.id', { allowEmpty: false }),
    title: requireText(input.session.title, 'session.title'),
  }
  if (!Array.isArray(input.cards)) throw protocolError('invalid_snapshot', '地图快照缺少 cards')
  const ids = new Set()
  const cards = input.cards.map((value, index) => {
    if (!isRecord(value)) throw protocolError('invalid_snapshot', `卡片 ${index} 必须是对象`)
    const id = requireText(value.id, `cards[${index}].id`, { allowEmpty: false })
    if (ids.has(id)) throw protocolError('invalid_snapshot', `卡片 ID 重复：${id}`)
    ids.add(id)
    if (!CARD_KINDS.has(value.kind)) throw protocolError('invalid_snapshot', `卡片 ${id} 的 kind 无效`)
    if (!VARIANTS.has(value.variant)) throw protocolError('invalid_snapshot', `卡片 ${id} 的 variant 无效`)
    if (!STATUSES.has(value.status)) throw protocolError('invalid_snapshot', `卡片 ${id} 的 status 无效`)
    if (!Array.isArray(value.results)) throw protocolError('invalid_snapshot', `卡片 ${id} 的 results 必须是数组`)
    return {
      id,
      parentId: nullableText(value.parentId, `cards[${index}].parentId`),
      sourceNodeId: requireText(value.sourceNodeId, `cards[${index}].sourceNodeId`, { allowEmpty: false }),
      responseNodeId: nullableText(value.responseNodeId, `cards[${index}].responseNodeId`),
      kind: value.kind,
      variant: value.variant,
      title: clip(requireText(value.title, `cards[${index}].title`), 80),
      answerPreview: clip(requireText(value.answerPreview, `cards[${index}].answerPreview`), 280),
      ...(value.errorPreview === undefined ? {} : { errorPreview: clip(requireText(value.errorPreview, `cards[${index}].errorPreview`), 140) }),
      createdAt: requireText(value.createdAt, `cards[${index}].createdAt`),
      status: value.status,
      latestRunId: nullableText(value.latestRunId, `cards[${index}].latestRunId`),
      results: value.results.map((result, resultIndex) => {
        if (!isRecord(result)) throw protocolError('invalid_snapshot', `卡片 ${id} 的结果 ${resultIndex} 无效`)
        return {
          kind: requireText(result.kind, `cards[${index}].results[${resultIndex}].kind`, { allowEmpty: false }),
          runId: requireText(result.runId, `cards[${index}].results[${resultIndex}].runId`, { allowEmpty: false }),
        }
      }),
    }
  })
  if (!Array.isArray(input.edges)) throw protocolError('invalid_snapshot', '地图快照缺少 edges')
  const edges = input.edges.map((value, index) => {
    if (!isRecord(value) || !nonEmpty(value.id) || !nonEmpty(value.from) || !nonEmpty(value.to) || !EDGE_KINDS.has(value.kind)) {
      throw protocolError('invalid_snapshot', `地图边 ${index} 无效`)
    }
    return { id: value.id, from: value.from, to: value.to, kind: value.kind }
  })
  if (!Array.isArray(input.activePath) || input.activePath.some(id => !isText(id))) {
    throw protocolError('invalid_snapshot', '地图快照 activePath 必须是字符串数组')
  }
  return {
    version: SESSION_MAP_PROTOCOL_VERSION,
    epoch,
    revision: input.revision,
    session,
    cards,
    edges,
    activePath: [...input.activePath],
    selectedCardId: input.selectedCardId === null ? null : requireText(input.selectedCardId, 'selectedCardId', { allowEmpty: false }),
    readingCardId: input.readingCardId === null ? null : requireText(input.readingCardId, 'readingCardId', { allowEmpty: false }),
  }
}

export class HostCardAdapter {
  constructor(snapshot) {
    this.snapshot = normalizeSnapshot(snapshot)
  }

  adapt() {
    const snapshot = this.snapshot
    const ids = new Set(snapshot.cards.map(card => card.id))
    return snapshot.cards.map((card, index) => {
      const size = HOST_CARD_SIZES[card.variant]
      const showAnswer = card.answerPreview !== '' || card.status === 'running'
      return {
        id: card.id,
        positionKey: card.id,
        dshThreadId: `host:${snapshot.session.id}`,
        sourceParentId: card.parentId,
        parentId: card.parentId !== null && ids.has(card.parentId) ? card.parentId : null,
        sourceSeq: undefined,
        turnIndex: index,
        naturalPosition: { x: CARD_MARGIN_X, y: CARD_MARGIN_Y },
        position: { x: CARD_MARGIN_X, y: CARD_MARGIN_Y },
        positionLocked: false,
        question: card.title,
        answer: showAnswer ? { text: card.answerPreview, pending: card.status === 'running' } : null,
        error: card.errorPreview ? { text: card.errorPreview } : null,
        processCount: 0,
        canContinue: false,
        hostCard: true,
        plainText: true,
        width: size.width,
        height: size.height,
        sourceNodeId: card.sourceNodeId,
        responseNodeId: card.responseNodeId,
        kind: card.kind,
        variant: card.variant,
        status: card.status,
        latestRunId: card.latestRunId,
        results: card.results.map(result => ({ ...result })),
        createdAt: card.createdAt,
        active: snapshot.activePath.includes(card.id),
        reading: snapshot.readingCardId === card.id,
      }
    })
  }
}

function readPosition(positions, id) {
  if (positions instanceof Map) return positions.get(id)
  return isRecord(positions) && !UNSAFE_KEYS.has(id) ? positions[id] : undefined
}

/**
 * The conversation's main line: the longest root-to-leaf chain.
 *
 * A branch is a detour from that line, so the layout draws the trunk as the
 * central axis and fans the branches out on both sides. Ties keep the earlier
 * card in snapshot order, which makes the axis stable across reloads.
 */
export function hostMainTrunk(cards) {
  if (!Array.isArray(cards) || cards.length === 0) return []
  const byId = new Map(cards.map(card => [card.id, card]))
  const depth = new Map()
  const depthOf = (card, seen = new Set()) => {
    if (depth.has(card.id)) return depth.get(card.id)
    if (seen.has(card.id)) return 0
    seen.add(card.id)
    const parent = card.parentId === null ? undefined : byId.get(card.parentId)
    const value = parent === undefined ? 0 : depthOf(parent, seen) + 1
    depth.set(card.id, value)
    return value
  }
  for (const card of cards) depthOf(card)
  let deepest = cards[0]
  for (const card of cards) {
    if (depth.get(card.id) > depth.get(deepest.id)) deepest = card
  }
  const trunk = []
  const seen = new Set()
  let cursor = deepest
  while (cursor !== undefined && !seen.has(cursor.id)) {
    seen.add(cursor.id)
    trunk.unshift(cursor.id)
    cursor = cursor.parentId === null ? undefined : byId.get(cursor.parentId)
  }
  return trunk
}

/**
 * The conversation tree drawn as a tree.
 *
 * Each card is one node; `parentId` is the only edge. The layout is a tidy
 * layered tree, not a set of per-branch lanes:
 *
 *   - leaves take consecutive slots in depth-first order, so every subtree owns
 *     a contiguous span of slots and sibling subtrees never interleave;
 *   - an inner node sits between the first and the last of its children, so its
 *     edges fan out inside its own span and cannot pass another subtree;
 *   - a level is one row (vertical) or one column (horizontal), as tall as the
 *     tallest card on it.
 *
 * Contiguous spans are exactly what rules out crossings: an edge never leaves
 * the span of its own subtree, and two subtrees never overlap. The lane scheme
 * this replaces picked the next free lane from one global alternating counter,
 * so a branch on the far right could hand a later child a lane on the far left —
 * the long edge across the whole map that made the picture unreadable.
 *
 * Serpentine keeps its document-like wrapped grid: it deliberately drops tree
 * geometry so a long conversation reads top to bottom, and crossings are the
 * price of that choice.
 */
export function layoutHostCards(cards, { mode = 'vertical', viewportWidth = 800, positions } = {}) {
  if (!Array.isArray(cards) || cards.length === 0) return cards ?? []
  const layoutMode = LAYOUT_MODES.has(mode) ? mode : 'vertical'
  const byId = new Map(cards.map(card => [card.id, card]))
  const children = new Map()
  const roots = []
  for (const card of cards) {
    // A card that names itself as its parent is a root: the alternative is an
    // edge from the card to itself.
    const parent = card.parentId !== null && card.parentId !== card.id ? byId.get(card.parentId) : undefined
    if (parent === undefined) roots.push(card.id)
    else {
      if (!children.has(parent.id)) children.set(parent.id, [])
      children.get(parent.id).push(card.id)
    }
  }

  const maxWidth = Math.max(...cards.map(card => card.width ?? HOST_CARD_SIZES.standard.width))
  const maxHeight = Math.max(...cards.map(card => card.height ?? HOST_CARD_SIZES.standard.height))

  // Reading order for the serpentine grid starts at the main line.
  if (layoutMode === 'serpentine') {
    const trunkIds = hostMainTrunk(cards)
    const trunk = trunkIds.map(id => byId.get(id)).filter(Boolean)
    const ordered = [...trunk]
    for (const card of cards) if (!trunkIds.includes(card.id)) ordered.push(card)
    const width = finite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 800
    const margin = 24
    const gapX = 28
    const columns = Math.max(1, Math.round((width - margin * 2 + gapX) / (maxWidth + gapX)))
    ordered.forEach((card, index) => {
      const row = Math.floor(index / columns)
      const column = index % columns
      const visualColumn = row % 2 === 0 ? column : columns - 1 - column
      card.naturalPosition = {
        x: Math.round(margin + visualColumn * (maxWidth + gapX)),
        y: Math.round(CARD_MARGIN_Y + row * (maxHeight + CARD_GAP_Y)),
      }
    })
    return applyHostPositions(cards, positions)
  }

  const horizontal = layoutMode === 'horizontal'
  const depthOf = new Map()
  const firstSlot = new Map()
  const lastSlot = new Map()
  let nextSlot = 0
  // Iterative DFS: a 300-turn conversation is a 300-deep chain, and recursion
  // would be one stack frame per turn of the picture.
  const laySubtree = rootId => {
    const stack = [{ id: rootId, depth: 0, next: 0 }]
    depthOf.set(rootId, 0)
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]
      const kids = children.get(frame.id) ?? []
      if (frame.next < kids.length) {
        const childId = kids[frame.next++]
        if (depthOf.has(childId)) continue
        depthOf.set(childId, frame.depth + 1)
        stack.push({ id: childId, depth: frame.depth + 1, next: 0 })
        continue
      }
      stack.pop()
      let first = Infinity
      let last = -Infinity
      for (const childId of kids) {
        if (!firstSlot.has(childId)) continue
        first = Math.min(first, firstSlot.get(childId))
        last = Math.max(last, lastSlot.get(childId))
      }
      if (first === Infinity) {
        firstSlot.set(frame.id, nextSlot)
        lastSlot.set(frame.id, nextSlot)
        nextSlot += 1
      } else {
        firstSlot.set(frame.id, first)
        lastSlot.set(frame.id, last)
      }
    }
  }
  for (const rootId of roots) if (!depthOf.has(rootId)) laySubtree(rootId)
  // A parent loop has no root to start from; give each leftover card its own
  // slot rather than dropping it from the map.
  for (const card of cards) if (!depthOf.has(card.id)) laySubtree(card.id)

  // One row (or column) per depth, as large as the largest card on that level,
  // so a tall card cannot be overlapped by the next level.
  const levelSize = new Map()
  for (const card of cards) {
    const depth = depthOf.get(card.id) ?? 0
    const size = horizontal ? (card.width ?? maxWidth) : (card.height ?? maxHeight)
    levelSize.set(depth, Math.max(levelSize.get(depth) ?? 0, size))
  }
  const deepest = Math.max(0, ...levelSize.keys())
  const levelAt = []
  let cursor = horizontal ? CARD_MARGIN_X : CARD_MARGIN_Y
  for (let depth = 0; depth <= deepest; depth++) {
    levelAt[depth] = cursor
    cursor += (levelSize.get(depth) ?? (horizontal ? maxWidth : maxHeight)) + (horizontal ? CARD_GAP_X : CARD_GAP_Y)
  }

  const slotStep = horizontal ? maxHeight + CARD_GAP_Y : maxWidth + CARD_GAP_X
  const slotOrigin = horizontal ? CARD_MARGIN_Y : CARD_MARGIN_X
  for (const card of cards) {
    const depth = depthOf.get(card.id) ?? 0
    const first = firstSlot.get(card.id) ?? 0
    const last = lastSlot.get(card.id) ?? first
    const cross = Math.round(slotOrigin + ((first + last) / 2) * slotStep)
    const main = levelAt[depth] ?? slotOrigin
    card.naturalPosition = horizontal ? { x: main, y: cross } : { x: cross, y: main }
  }
  return applyHostPositions(cards, positions)
}

/** Saved drags win; everything else takes its computed place. */
function applyHostPositions(cards, positions) {
  for (const card of cards) {
    const saved = readPosition(positions, card.id)
    if (saved !== undefined && finite(saved.x) && finite(saved.y)) {
      card.position = { x: saved.x, y: saved.y }
      card.positionLocked = true
    } else {
      card.position = { ...card.naturalPosition }
      card.positionLocked = false
    }
  }
  return cards
}

export function hostScopedCards(cards, snapshot, scopeMode = 'session') {
  if (scopeMode !== 'branch') return cards
  const byId = new Map(cards.map(card => [card.id, card]))
  const children = new Map()
  for (const card of cards) {
    if (card.parentId === null) continue
    if (!children.has(card.parentId)) children.set(card.parentId, [])
    children.get(card.parentId).push(card.id)
  }
  const activePath = (snapshot?.activePath ?? []).filter(id => byId.has(id))
  const allowed = new Set(activePath)
  const endpoint = activePath.at(-1)
  if (endpoint !== undefined) {
    const pending = [...(children.get(endpoint) ?? [])]
    while (pending.length > 0) {
      const id = pending.pop()
      if (allowed.has(id)) continue
      allowed.add(id)
      pending.push(...(children.get(id) ?? []))
    }
  }
  return cards.filter(card => allowed.has(card.id))
}

/**
 * Whether the camera's viewport overlaps at least one card.
 *
 * The camera is a saved preference, but the layout can change under it — a new
 * turn, a switch of layout mode, or a frame upgrade that lays the tree out
 * differently. A camera that frames nothing is a blank map with no hint of where
 * the conversation went, so the host re-centres on the card being read instead.
 */
export function hostViewportShowsCard(cards, camera, viewport, { padding = 24 } = {}) {
  if (!Array.isArray(cards) || cards.length === 0) return false
  if (!isRecord(camera) || !isRecord(viewport)) return false
  if (!finite(camera.x) || !finite(camera.y) || !finite(camera.zoom) || camera.zoom <= 0) return false
  const width = finite(viewport.width) ? viewport.width : 0
  const height = finite(viewport.height) ? viewport.height : 0
  if (width <= 0 || height <= 0) return false
  const left = (padding - camera.x) / camera.zoom
  const top = (padding - camera.y) / camera.zoom
  const right = (width - padding - camera.x) / camera.zoom
  const bottom = (height - padding - camera.y) / camera.zoom
  return cards.some(card => {
    const position = card?.position
    if (!isRecord(position) || !finite(position.x) || !finite(position.y)) return false
    const cardWidth = finite(card.width) ? card.width : HOST_CARD_SIZES.standard.width
    const cardHeight = finite(card.height) ? card.height : HOST_CARD_SIZES.standard.height
    return position.x < right && position.x + cardWidth > left
      && position.y < bottom && position.y + cardHeight > top
  })
}

const minimapClamp = (value, min, max) => Math.min(max, Math.max(min, value))

/** Project the whole scoped graph and the current world viewport into a small map. */
export function hostMinimapGeometry(cards, viewport, camera, { width = 180, height = 120, padding = 8 } = {}) {
  if (!Array.isArray(cards) || cards.length === 0 || !isRecord(viewport) || !isRecord(camera)) return null
  if (!finite(viewport.width) || !finite(viewport.height) || viewport.width <= 0 || viewport.height <= 0) return null
  if (!finite(camera.x) || !finite(camera.y) || !finite(camera.zoom) || camera.zoom <= 0) return null
  const mapWidth = finite(width) && width > 0 ? width : 180
  const mapHeight = finite(height) && height > 0 ? height : 120
  const inset = finite(padding) ? Math.max(0, Math.min(padding, mapWidth / 3, mapHeight / 3)) : 8
  const positioned = cards.filter(card => isRecord(card?.position) && finite(card.position.x) && finite(card.position.y))
  if (positioned.length === 0) return null
  const minX = Math.min(...positioned.map(card => card.position.x))
  const minY = Math.min(...positioned.map(card => card.position.y))
  const maxX = Math.max(...positioned.map(card => card.position.x + (finite(card.width) ? card.width : 284)))
  const maxY = Math.max(...positioned.map(card => card.position.y + (finite(card.height) ? card.height : 220)))
  const graphWidth = Math.max(1, maxX - minX)
  const graphHeight = Math.max(1, maxY - minY)
  const availableWidth = Math.max(1, mapWidth - inset * 2)
  const availableHeight = Math.max(1, mapHeight - inset * 2)
  const scale = Math.min(availableWidth / graphWidth, availableHeight / graphHeight)
  const offsetX = inset + (availableWidth - graphWidth * scale) / 2 - minX * scale
  const offsetY = inset + (availableHeight - graphHeight * scale) / 2 - minY * scale
  const world = {
    left: -camera.x / camera.zoom,
    top: -camera.y / camera.zoom,
    right: (viewport.width - camera.x) / camera.zoom,
    bottom: (viewport.height - camera.y) / camera.zoom,
  }
  const viewportLeft = minimapClamp(offsetX + world.left * scale, 0, mapWidth)
  const viewportTop = minimapClamp(offsetY + world.top * scale, 0, mapHeight)
  const viewportRight = minimapClamp(offsetX + world.right * scale, 0, mapWidth)
  const viewportBottom = minimapClamp(offsetY + world.bottom * scale, 0, mapHeight)
  return {
    width: mapWidth,
    height: mapHeight,
    scale,
    offsetX,
    offsetY,
    bounds: { left: minX, top: minY, right: maxX, bottom: maxY },
    world,
    cards: positioned.map(card => ({
      id: card.id,
      x: offsetX + card.position.x * scale,
      y: offsetY + card.position.y * scale,
      width: Math.max(1, (finite(card.width) ? card.width : 284) * scale),
      height: Math.max(1, (finite(card.height) ? card.height : 220) * scale),
      active: card.active === true,
      selected: card.id === camera.selectedCardId,
    })),
    viewport: {
      x: viewportLeft,
      y: viewportTop,
      width: Math.max(0, viewportRight - viewportLeft),
      height: Math.max(0, viewportBottom - viewportTop),
    },
  }
}

export function hostMinimapWorldPoint(geometry, x, y) {
  if (!isRecord(geometry) || !finite(geometry.scale) || geometry.scale <= 0) return null
  return {
    x: (x - geometry.offsetX) / geometry.scale,
    y: (y - geometry.offsetY) / geometry.scale,
  }
}

export function normalizeViewState(input) {
  const value = isRecord(input) ? input : {}
  const camera = isRecord(value.camera) ? value.camera : {}
  const positions = {}
  if (isRecord(value.positions)) {
    for (const [id, position] of Object.entries(value.positions)) {
      if (UNSAFE_KEYS.has(id) || !isRecord(position) || !finite(position.x) || !finite(position.y)) continue
      positions[id] = { x: position.x, y: position.y }
    }
  }
  return {
    version: SESSION_MAP_PROTOCOL_VERSION,
    camera: {
      x: finite(camera.x) ? camera.x : 0,
      y: finite(camera.y) ? camera.y : 0,
      zoom: finite(camera.zoom) ? Math.min(4, Math.max(.2, camera.zoom)) : 1,
    },
    positions,
    collapsedIds: Array.isArray(value.collapsedIds) ? [...new Set(value.collapsedIds.filter(isText))] : [],
    selectedCardId: isText(value.selectedCardId) ? value.selectedCardId : null,
    scopeMode: value.scopeMode === 'branch' ? 'branch' : 'session',
    layoutMode: LAYOUT_MODES.has(value.layoutMode) ? value.layoutMode : 'vertical',
    listMode: value.listMode === true,
  }
}

const THEME_TOKENS = Object.freeze({
  '--page': '--map-page',
  '--panel-solid': '--map-panel',
  '--panel-soft': '--map-panel-soft',
  '--panel-raised': '--map-panel-raised',
  '--text': '--map-text',
  '--text-strong': '--map-text-strong',
  '--text-secondary': '--map-text-secondary',
  '--text-muted': '--map-text-muted',
  '--border': '--map-border',
  '--border-strong': '--map-border-strong',
  '--accent': '--map-accent',
  '--accent-strong': '--map-accent-strong',
  '--accent-soft': '--map-accent-soft',
  '--accent-border': '--map-accent-border',
  '--danger': '--map-danger',
  '--font-sans': '--map-font-sans',
  '--font-mono': '--map-font-mono',
})

function safeCssValue(value) {
  return isText(value) && value.length <= 500
    && !/[\u0000-\u001f\u007f;{}@]/.test(value)
    && !/url\s*\(|expression\s*\(|javascript\s*:/i.test(value)
}

export function themeCssVariables(tokens, dark = false) {
  const mapped = { '--map-color-scheme': dark === true ? 'dark' : 'light' }
  if (!isRecord(tokens)) return mapped
  for (const [source, target] of Object.entries(THEME_TOKENS)) {
    if (!safeCssValue(tokens[source])) continue
    mapped[target] = tokens[source]
  }
  // Existing toolbar/menu classes share these aliases; values still originate
  // from the host token message rather than a frame-owned palette.
  if (mapped['--map-panel'] !== undefined) mapped['--select-surface'] = mapped['--map-panel']
  if (mapped['--map-text'] !== undefined) mapped['--select-text'] = mapped['--map-text']
  if (mapped['--map-border'] !== undefined) mapped['--select-border'] = mapped['--map-border']
  if (mapped['--map-panel-soft'] !== undefined) mapped['--select-hover'] = mapped['--map-panel-soft']
  if (mapped['--map-accent-soft'] !== undefined) mapped['--select-selected'] = mapped['--map-accent-soft']
  if (mapped['--map-accent'] !== undefined) {
    mapped['--select-focus'] = mapped['--map-accent']
    mapped['--canvas-control-accent'] = mapped['--map-accent']
  }
  if (mapped['--map-accent-soft'] !== undefined) mapped['--canvas-control-tint'] = mapped['--map-accent-soft']
  return mapped
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[character]))
const selectorValue = value => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
const STATUS_LABELS = Object.freeze({
  answered: '已回答', running: '生成中', waiting_input: '等待输入',
  failed: '失败', cancelled: '已取消', unanswered: '未回答',
})
const STATUS_ICONS = Object.freeze({
  answered: '●', running: '◌', waiting_input: '…', failed: '×', cancelled: '−', unanswered: '—',
})
const KIND_LABELS = Object.freeze({ question: '问题', followup: '追问', side: '旁问' })
const RESULT_LABELS = Object.freeze({ quiz: '测验', research: '研究', chart: '图表', visualization: '图表', map: '地图', diagram: '示意图' })

function resultBadge(card, result) {
  const label = RESULT_LABELS[result.kind] ?? result.kind
  return `<button class="host-result-badge" type="button" data-action="locate-result" data-card="${escapeHtml(card.id)}" data-run="${escapeHtml(result.runId)}" aria-label="定位到${escapeHtml(label)}结果">${escapeHtml(label)}</button>`
}

export function renderHostCard(card, graph = { childCounts: new Map() }, {
  overview = false,
  selectedId = null,
  activePath = new Set(),
  readingCardId = null,
  collapsedIds = new Set(),
} = {}) {
  const selected = card.id === selectedId ? ' selected' : ''
  const active = activePath instanceof Set ? activePath.has(card.id) : Array.isArray(activePath) && activePath.includes(card.id)
  const reading = card.id === readingCardId
  const childCount = graph.childCounts?.get(card.id) ?? 0
  const collapsed = collapsedIds.has(card.id)
  const fold = childCount === 0 ? '' : `<button class="graph-fold-button${collapsed ? ' collapsed' : ''}" data-action="toggle-card-children" data-card="${escapeHtml(card.id)}" aria-expanded="${collapsed ? 'false' : 'true'}" aria-label="${collapsed ? '展开后续对话' : '折叠后续对话'}" title="${collapsed ? '展开后续对话' : '折叠后续对话'}"><svg aria-hidden="true" viewBox="0 0 16 16"><path d="M3.5 8h9"/>${collapsed ? '<path d="M8 3.5v9"/>' : ''}</svg></button>`
  const status = STATUS_LABELS[card.status] ?? STATUS_LABELS.unanswered
  const statusIcon = STATUS_ICONS[card.status] ?? STATUS_ICONS.unanswered
  const answer = card.answer?.text ?? ''
  const placeholder = card.status === 'running' ? '正在生成回答…'
    : card.status === 'failed' ? '本轮未完成'
      : card.status === 'cancelled' ? '已取消'
        : card.status === 'waiting_input' ? '等待输入'
          : card.status === 'unanswered' ? '未回答' : '暂无回答预览'
  const results = card.results?.length ? `<footer class="host-card-results">${card.results.map(result => resultBadge(card, result)).join('')}</footer>` : ''
  return `<article class="thread-card host-card${selected}${active ? ' is-active' : ''}${reading ? ' is-reading' : ''}${overview ? ' card-overview' : ''}" data-card-id="${escapeHtml(card.id)}" data-testid="map-card" data-host-card="true" data-position-key="${escapeHtml(card.positionKey ?? card.id)}" data-thread="${escapeHtml(card.dshThreadId)}" data-source-node="${escapeHtml(card.sourceNodeId)}" data-response-node="${escapeHtml(card.responseNodeId ?? '')}" data-status="${escapeHtml(card.status)}" data-variant="${escapeHtml(card.variant)}" style="left:${card.position.x}px;top:${card.position.y}px;width:${card.width}px;height:${card.height}px;--thread-color:var(--map-accent)">
    <button class="node-handle" data-drag-card="${escapeHtml(card.id)}" aria-label="拖动 ${escapeHtml(card.question)}" title="拖动卡片"></button>
    ${fold}
    <div class="thread-card-head" data-card-drag-title><span class="topic-dot"></span><button class="thread-title" data-action="select-card" data-card="${escapeHtml(card.id)}" title="单击在对话中定位 · 拖动移动：${escapeHtml(card.question)}">${escapeHtml(card.question)}</button></div>
    <div class="thread-meta"><span>${KIND_LABELS[card.kind] ?? '问题'}</span><span class="host-card-status status-${escapeHtml(card.status)}"><i aria-hidden="true">${statusIcon}</i>${status}</span>${active ? '<span class="host-current-mark">当前</span>' : ''}</div>
    <div class="thread-answer host-card-preview"><p>${escapeHtml(answer || placeholder)}</p>${card.error === null || card.error === undefined ? '' : `<p class="thread-answer-error">${escapeHtml(card.error.text)}</p>`}</div>
    ${results}
  </article>`
}

export function renderHostList(cards, snapshot, collapsedIds = new Set()) {
  const byId = new Map(cards.map(card => [card.id, card]))
  const depthOf = card => {
    let depth = 0
    let parentId = card.parentId
    const visited = new Set([card.id])
    while (parentId !== null && byId.has(parentId) && !visited.has(parentId) && depth < cards.length) {
      visited.add(parentId)
      depth++
      parentId = byId.get(parentId).parentId
    }
    return depth
  }
  const activePath = new Set(snapshot?.activePath ?? [])
  return cards.map(card => {
    const depth = depthOf(card)
    const selected = card.id === snapshot?.selectedCardId ? ' selected' : ''
    const active = activePath.has(card.id) ? ' is-active' : ''
    const reading = card.id === snapshot?.readingCardId ? ' is-reading' : ''
    const status = STATUS_LABELS[card.status] ?? STATUS_LABELS.unanswered
    const results = card.results?.length ? `<span class="host-list-results">${card.results.map(result => resultBadge(card, result)).join('')}</span>` : ''
    return `<div class="host-list-row${selected}${active}${reading}" data-testid="map-list-row" data-card-id="${escapeHtml(card.id)}" style="--list-depth:${depth}">
      <button class="host-list-select" type="button" data-action="select-card" data-card="${escapeHtml(card.id)}" aria-current="${active ? 'true' : 'false'}"><span class="host-list-marker" aria-hidden="true">${STATUS_ICONS[card.status] ?? '—'}</span><span class="host-list-copy"><strong>${escapeHtml(card.question)}</strong><small>${KIND_LABELS[card.kind] ?? '问题'} · ${status} · ${escapeHtml(card.answer?.text ?? (card.status === 'unanswered' ? '未回答' : ''))}</small></span></button>
      ${results}
    </div>`
  }).join('')
}

export class HostFrameBridge {
  constructor(options = {}) {
    this.window = options.window ?? globalThis.window
    this.parent = this.window.parent
    this.origin = this.window.location.origin
    this.onInit = options.onInit ?? (() => {})
    this.onUpdate = options.onUpdate ?? (() => {})
    this.onTheme = options.onTheme ?? (() => {})
    this.onRestoreView = options.onRestoreView ?? (() => {})
    this.onCommand = options.onCommand ?? (() => {})
    this.onFatalError = options.onFatalError ?? (() => {})
    this.getViewState = options.getViewState ?? (() => normalizeViewState(null))
    this.setTimer = options.setTimeout?.bind(this.window) ?? this.window.setTimeout.bind(this.window)
    this.clearTimer = options.clearTimeout?.bind(this.window) ?? this.window.clearTimeout.bind(this.window)
    this.listener = event => this.handleMessage(event)
    this.started = false
    this.initialized = false
    this.epoch = null
    this.revision = -1
    this.snapshot = null
    this.pending = []
    this.viewTimer = 0
    this.lastViewSignature = ''
    this.fatalNotified = false
  }

  start() {
    if (this.started) return
    this.started = true
    this.window.addEventListener('message', this.listener)
    this.send('map:ready', {})
  }

  destroy() {
    this.window.removeEventListener('message', this.listener)
    if (this.viewTimer !== 0) this.clearTimer(this.viewTimer)
    this.viewTimer = 0
    this.started = false
  }

  send(type, payload = {}) {
    if (this.parent === this.window || !this.origin || this.origin === 'null') return false
    const message = {
      ...payload,
      source: 'dsh-synapse',
      type,
      protocolVersion: SESSION_MAP_PROTOCOL_VERSION,
    }
    if (this.epoch !== null && payload.epoch === undefined) message.epoch = this.epoch
    this.parent.postMessage(message, this.origin)
    return true
  }

  handleMessage(event) {
    if (event.source !== this.parent || event.origin !== this.origin) return false
    const data = event.data
    if (!isRecord(data) || !isText(data.type) || !data.type.startsWith('map:')) return false
    if (data.protocolVersion !== undefined && data.protocolVersion !== SESSION_MAP_PROTOCOL_VERSION) {
      this.protocolMismatch()
      return true
    }
    this.process(data)
    return true
  }

  process(data) {
    if (data.type === 'map:init') {
      if (this.initialized) return
      let snapshot
      try { snapshot = normalizeSnapshot(data.snapshot) }
      catch (error) { this.reportError(error.code ?? 'invalid_snapshot', error.message); return }
      if (!nonEmpty(data.epoch) || !Number.isSafeInteger(data.revision) || data.revision < 0) {
        this.reportError('invalid_init', '地图初始化参数无效')
        return
      }
      this.initialized = true
      this.epoch = data.epoch
      this.revision = data.revision
      this.snapshot = snapshot
      const viewState = normalizeViewState(data.viewState)
      try {
        this.onTheme({ tokens: isRecord(data.theme?.tokens) ? data.theme.tokens : data.theme ?? {}, dark: data.theme?.dark === true, reducedMotion: data.theme?.reducedMotion === true })
        this.onInit({ epoch: this.epoch, revision: this.revision, snapshot, theme: data.theme ?? null, viewState })
      } catch (error) {
        this.reportError('init_failed', error instanceof Error ? error.message : '地图初始化失败')
        return
      }
      const pending = this.pending
      this.pending = []
      for (const message of pending) this.process(message)
      return
    }
    if (data.type === 'map:theme') {
      this.callSafely(this.onTheme, { tokens: isRecord(data.tokens) ? data.tokens : {}, dark: data.dark === true, reducedMotion: data.reducedMotion === true }, 'theme_failed')
      return
    }
    if (!this.initialized) {
      if (['map:update', 'map:restore-view', 'map:command'].includes(data.type)) this.pending.push(data)
      return
    }
    if (data.type === 'map:update') {
      if (data.epoch !== this.epoch || !Number.isSafeInteger(data.revision) || data.revision <= this.revision) return
      let snapshot
      try { snapshot = normalizeSnapshot(data.snapshot) }
      catch (error) { this.reportError(error.code ?? 'invalid_snapshot', error.message); return }
      this.revision = data.revision
      this.snapshot = snapshot
      this.callSafely(this.onUpdate, snapshot, 'update_failed')
      return
    }
    if (data.epoch !== this.epoch) return
    if (data.type === 'map:restore-view') this.callSafely(this.onRestoreView, normalizeViewState(data.viewState), 'restore_failed')
    if (data.type === 'map:command') {
      const command = data.command ?? data.action ?? data.payload?.type
      if (isText(command) && command !== '') this.callSafely(this.onCommand, { type: command, payload: isRecord(data.payload) ? data.payload : {} }, 'command_failed')
    }
  }

  callSafely(callback, value, code) {
    try { callback(value) }
    catch (error) { this.reportError(code, error instanceof Error ? error.message : '地图操作失败') }
  }

  protocolMismatch() {
    const message = '地图版本需要更新'
    this.reportError('unsupported_protocol', message)
    if (!this.fatalNotified) {
      this.fatalNotified = true
      this.onFatalError(message)
    }
  }

  locate(card, runId = undefined) {
    if (!this.initialized || !isRecord(card)) return
    this.send('map:locate', {
      cardId: card.id,
      sourceNodeId: card.sourceNodeId,
      ...(nonEmpty(runId) ? { runId } : {}),
    })
  }

  select(cardId) {
    if (!this.initialized) return
    this.send('map:select', { cardId: isText(cardId) ? cardId : null })
  }

  continueAt(card, responseNodeId) {
    if (!this.initialized || !isRecord(card)) return
    this.send('map:continue-at', { cardId: card.id, responseNodeId })
  }

  viewChanged(viewState) {
    if (!this.initialized) return
    if (this.viewTimer !== 0) this.clearTimer(this.viewTimer)
    this.viewTimer = this.setTimer(() => {
      this.viewTimer = 0
      const state = normalizeViewState(viewState ?? this.getViewState())
      const signature = JSON.stringify(state)
      if (signature === this.lastViewSignature) return
      this.lastViewSignature = signature
      this.send('map:view-changed', { viewState: state })
    }, 150)
  }

  reportError(code, message) {
    const safe = String(message ?? '地图错误').replace(/[\r\n]+/g, ' ').slice(0, 300)
    this.send('map:error', { code: String(code ?? 'map_error').slice(0, 80), message: safe })
  }
}

export const SESSION_MAP_PROTOCOL = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://dsh-synapse.invalid/protocol/session-map/v1.json',
  title: 'SessionMapSnapshot',
  type: 'object',
  additionalProperties: true,
  required: ['version', 'epoch', 'revision', 'session', 'cards', 'edges', 'activePath', 'selectedCardId', 'readingCardId'],
  properties: {
    version: { const: SESSION_MAP_PROTOCOL_VERSION },
    epoch: { type: 'string', minLength: 1 },
    revision: { type: 'integer', minimum: 0 },
    session: {
      type: 'object', additionalProperties: true, required: ['id', 'title'],
      properties: { id: { type: 'string', minLength: 1 }, title: { type: 'string' } },
    },
    cards: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: true,
        required: ['id', 'parentId', 'sourceNodeId', 'responseNodeId', 'kind', 'variant', 'title', 'answerPreview', 'createdAt', 'status', 'latestRunId', 'results'],
        properties: {
          id: { type: 'string', minLength: 1 },
          parentId: { type: ['string', 'null'] },
          sourceNodeId: { type: 'string', minLength: 1 },
          responseNodeId: { type: ['string', 'null'] },
          kind: { enum: ['question', 'followup', 'side'] },
          variant: { enum: ['standard', 'side'] },
          title: { type: 'string', maxLength: 80 },
          answerPreview: { type: 'string', maxLength: 280 },
          errorPreview: { type: 'string', maxLength: 140 },
          createdAt: { type: 'string' },
          status: { enum: [...STATUSES] },
          latestRunId: { type: ['string', 'null'] },
          results: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: true, required: ['kind', 'runId'],
              properties: { kind: { type: 'string', minLength: 1 }, runId: { type: 'string', minLength: 1 } },
            },
          },
        },
      },
    },
    edges: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: true, required: ['id', 'from', 'to', 'kind'],
        properties: {
          id: { type: 'string', minLength: 1 }, from: { type: 'string', minLength: 1 },
          to: { type: 'string', minLength: 1 }, kind: { enum: ['dialogue', 'branch', 'side'] },
        },
      },
    },
    activePath: { type: 'array', items: { type: 'string' } },
    selectedCardId: { type: ['string', 'null'] },
    readingCardId: { type: ['string', 'null'] },
  },
  $defs: {
    viewState: {
      type: 'object', additionalProperties: true, required: ['version', 'camera', 'positions', 'collapsedIds', 'selectedCardId', 'scopeMode', 'layoutMode', 'listMode'],
      properties: {
        version: { const: SESSION_MAP_PROTOCOL_VERSION },
        camera: {
          type: 'object', additionalProperties: false, required: ['x', 'y', 'zoom'],
          properties: { x: { type: 'number' }, y: { type: 'number' }, zoom: { type: 'number', minimum: .2, maximum: 4 } },
        },
        positions: { type: 'object', additionalProperties: { type: 'object', additionalProperties: false, required: ['x', 'y'], properties: { x: { type: 'number' }, y: { type: 'number' } } } },
        collapsedIds: { type: 'array', items: { type: 'string' } },
        selectedCardId: { type: ['string', 'null'] },
        scopeMode: { enum: ['session', 'branch'] },
        layoutMode: { enum: ['vertical', 'horizontal', 'serpentine'] },
        listMode: { type: 'boolean' },
      },
    },
  },
}

globalThis.HostData = {
  SESSION_MAP_PROTOCOL_VERSION,
  HOST_FRAME_VERSION,
  HOST_CARD_SIZES,
  SESSION_MAP_PROTOCOL,
  normalizeSnapshot,
  normalizeViewState,
  HostCardAdapter,
  HostFrameBridge,
  layoutHostCards,
  hostMainTrunk,
  hostViewportShowsCard,
  hostScopedCards,
  hostMinimapGeometry,
  hostMinimapWorldPoint,
  themeCssVariables,
  renderHostCard,
  renderHostList,
}
