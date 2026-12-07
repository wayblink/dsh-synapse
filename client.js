window.__ModuleLoader__.load({
  id: 'dsh-synapse',
  factory: require => {
    const React = require('react')
    const h = React.createElement
    const module = { exports: {} }
    // Consumer identity for owned Session references. The Client records
    // positive reference counts per source; nothing else reads this string.
    const SESSION_SOURCE = 'synapse'
    // Shown when a Session is gone or no longer reachable from this browser.
    const NO_SESSION = '关联的 DSH 会话已不可用'
    // The right Sidebar tab type and its body. The type id is unique across
    // registrations; the kind is what the controller opens by name.
    const TAB_ID = 'dsh-synapse/map'
    const TAB_KIND = 'dsh-synapse-map'
    // The map page is served by this plugin's own Host routes. `embed=1` tells
    // it that it lives inside the dock, so it drops the chrome it only needs as
    // a standalone page.
    const MAP_SRC = 'synapse/?embed=1'
    const currentSession = ctx => {
      const snapshot = ctx.sessions.list.getSnapshot()
      // 0.1.7 removed `list.current`: the Main view's own reference count is the
      // Client's current-Session signal. `ui-workspace` derives the highlighted
      // Session row from the same fact, so both stay in step by construction.
      const session = Object.values(snapshot.byId).find(row => (row.retainedBy?.mainView ?? 0) > 0)
      return session === undefined ? null : { id: session.id, title: session.displayTitle, cwd: session.cwd ?? null }
    }
    const sessionSnapshot = ctx => {
      const snapshot = ctx.sessions.list.getSnapshot()
      return snapshot.ids.map(id => {
        const session = snapshot.byId[id]
        return session === undefined ? null : { id, title: session.displayTitle, cwd: session.cwd ?? null, parentId: session.parentId ?? null, blank: session.blank }
      }).filter(Boolean)
    }
    const workspaceSnapshot = ctx => {
      const sessions = ctx.sessions.list.getSnapshot()
      const snapshot = ctx.workspaces.list.getSnapshot()
      const accounted = new Set(snapshot.items.flatMap(workspace => workspace.sessionIds))
      return [
        ...snapshot.items.map(workspace => ({ id: workspace.workspaceId, title: workspace.title, path: workspace.path, sessionIds: workspace.sessionIds })),
        { id: 'dsh-ungrouped', title: '未分组', path: null, sessionIds: sessions.ids.filter(id => !accounted.has(id)) },
      ]
    }
    // DSH owns which Sessions are archived. The map mirrors that set so an
    // archived Session stops drawing cards, and archives through the same
    // Workspace action instead of keeping a second hidden list (#21 / #19).
    const archivedSessionIds = ctx => {
      const snapshot = ctx.workspaces.list.getSnapshot()
      return Array.isArray(snapshot.archivedSessionIds) ? snapshot.archivedSessionIds.map(String) : []
    }

    module.exports.inject = [
      'sessions', 'workspaces', 'uiWorkspace', 'uiConversation', 'layout',
      'slots', 'sidebarRight', 'sidebarRightTabs',
    ]
    module.exports.apply = ctx => {
      // Every mounted map iframe. A tab may be shown in more than one pane; the
      // bridge talks to all of them and the map is alive while any remains.
      const frames = new Set()
      let disposed = false
      const mapAlive = () => {
        for (const frame of frames) if (frame.isConnected) return true
        return false
      }
      const send = (type, payload) => {
        for (const frame of frames) {
          if (!frame.isConnected) continue
          frame.contentWindow?.postMessage({ source: 'dsh-synapse', type, ...payload }, location.origin)
        }
      }
      const prompt = async (sessionId, text) => {
        // 0.1.7 owns Session lifetime explicitly: `scope()` only borrows an
        // already-retained generation, so sending needs a reference of our own.
        let reference
        try {
          reference = ctx.sessions.retain(sessionId, { source: SESSION_SOURCE })
          await reference.ready
        } catch {
          reference?.release()
          throw new Error(NO_SESSION)
        }
        try {
          const result = await reference.binding.session.prompt([{ type: 'text', text }], 'queue')
          if (!result.ok) throw new Error(result.error?.message ?? 'DSH 未接受这条消息')
        } finally {
          reference.release()
        }
      }

      // Mounting is idempotent. A hot-reloaded or re-applied instance used to
      // leave the previous shell on the page; drop whatever a previous instance
      // left behind.
      for (const stale of document.querySelectorAll('.dsh-synapse-host, .dsh-synapse-switch, .dsh-synapse-overlay')) stale.remove()
      const style = document.createElement('style')
      style.dataset.dshSynapse = ''
      style.textContent = [
        // The tab body is a plain pane: the iframe owns its own scrolling.
        '.dsh-synapse-tab{position:relative;display:block;width:100%;height:100%;min-height:0;overflow:hidden;background:var(--dsw-alias-bg-page,var(--dsw-alias-bg-primary,#fff))}',
        '.dsh-synapse-tab>iframe{display:block;width:100%;height:100%;border:0}',
        // The way into the panel, seated with the Session utilities.
        '.dsh-synapse-header-button{display:inline-flex;height:28px;min-width:28px;align-items:center;justify-content:center;gap:4px;border:0;border-radius:6px;background:transparent;padding:0 6px;color:var(--dsw-alias-text-secondary,#6b7280);font:inherit;font-size:12px;line-height:1;cursor:pointer}',
        '.dsh-synapse-header-button:hover{background:var(--dsw-alias-bg-muted,#f3f4f6);color:var(--dsw-alias-text-primary,#111827)}',
        '.dsh-synapse-header-button:focus-visible{outline:2px solid var(--dsw-alias-accent,#3478f6);outline-offset:1px}',
        '.dsh-synapse-header-button svg{width:16px;height:16px;flex:none;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}',
        '.dsh-synapse-header-button span{white-space:nowrap}',
      ].join('')
      document.head.append(style)

      // --- Session metadata sync -------------------------------------------
      // The map draws one card per Session, so it needs the list metadata even
      // while the tab is showing something else. Uploads are batched by byte
      // budget and acknowledged per batch so a failure retries only its tail.
      const SYNC_BATCH_BYTES = 24 * 1024
      const SYNC_DELAY_MS = 300
      const SYNC_TIMEOUT_MS = 15_000
      const encoder = new TextEncoder()
      // Only acknowledged metadata counts as synced. A failed response may
      // still have committed on the server, so touched ids must be reconciled
      // even if their metadata reverted or they disappeared while in flight.
      const acknowledgedSessions = new Map()
      const uncertainSessions = new Set()
      let syncTimer = 0
      let syncController = null
      let syncInFlight = false
      let syncPending = false
      let syncRetryDelay = 1_000
      let blockedSnapshot = null
      // One live record per catalogued Session. The pre-0.1.7 Client minted a
      // Session scope on demand for any listed id, so live state was readable
      // for every card; 0.1.7 mints none, so a Chat view is readable only while
      // something holds a reference. A card whose Session is not observable
      // still reports its `running` flag from the list row, because only the
      // streaming text needs the view.
      const liveSessions = new Map()
      // References this plugin owns, so it can read a running Session's Chat
      // view without depending on another surface retaining it.
      const ownReferences = new Map()

      const publishLiveSession = id => {
        if (!mapAlive()) return
        const text = liveSessions.get(id)?.chat?.getSnapshot()?.legacy.partial?.blocks
          .filter(block => block.kind === 'text').map(block => block.text).join('\n') ?? ''
        const running = ctx.sessions.list.getSnapshot().byId[id]?.running === true
        send('synapse:live-reply', { sessionId: id, running, text })
      }

      const detachLiveSession = record => {
        for (const unsubscribe of record.unsubscribers) unsubscribe()
      }
      const clearLiveSessions = () => {
        for (const record of liveSessions.values()) detachLiveSession(record)
        liveSessions.clear()
        for (const reference of ownReferences.values()) reference.release()
        ownReferences.clear()
      }

      // A running Session is the only kind that produces live text, so it is the
      // only kind worth opening a reference — and its history read — for.
      const syncObservedSessions = () => {
        const rows = ctx.sessions.list.getSnapshot()
        const ids = new Set(rows.ids)
        for (const id of rows.ids) {
          const held = ownReferences.has(id)
          const wanted = mapAlive() && rows.byId[id]?.running === true && (held || ctx.sessions.binding(id) === undefined)
          if (wanted && !held) {
            try {
              const reference = ctx.sessions.retain(id, { source: SESSION_SOURCE })
              void reference.ready.catch(() => {})
              ownReferences.set(id, reference)
            } catch { /* the Session is not retainable right now */ }
          } else if (!wanted && held) {
            ownReferences.get(id).release()
            ownReferences.delete(id)
          }
        }
        for (const [id, reference] of ownReferences) {
          if (ids.has(id)) continue
          reference.release()
          ownReferences.delete(id)
        }
      }

      const syncLiveSessions = () => {
        if (disposed) return
        // No map is mounted: drop every live subscription instead of walking
        // the whole catalog on each session-list change.
        if (!mapAlive()) {
          if (liveSessions.size > 0) clearLiveSessions()
          return
        }
        syncObservedSessions()
        const ids = ctx.sessions.list.getSnapshot().ids
        const present = new Set(ids)
        for (const id of ids) {
          const binding = ctx.sessions.binding(id)
          let record = liveSessions.get(id)
          // Rebuild when the observable source appears or disappears, and when a
          // same-id generation replaced the borrowed binding.
          if (record !== undefined && record.binding !== binding) {
            detachLiveSession(record)
            record = undefined
          }
          if (record === undefined) {
            let chat
            if (binding !== undefined) {
              try { chat = ctx.uiConversation.binding(id).target('chat') } catch { chat = undefined }
            }
            liveSessions.set(id, {
              binding,
              chat,
              // `target('chat')` is the only reader that activates the view
              // target: its snapshot stays undefined until something subscribes.
              unsubscribers: chat === undefined
                ? []
                : [chat.subscribe(() => publishLiveSession(id)), binding.session.subscribe(() => publishLiveSession(id))],
            })
          }
        }
        for (const [id, record] of liveSessions) {
          if (present.has(id)) continue
          detachLiveSession(record)
          liveSessions.delete(id)
        }
      }
      // Always runs after `syncLiveSessions`, so a newly attached Session gets
      // its first report here rather than publishing twice on the same sync.
      const publishLiveSessions = () => { for (const id of liveSessions.keys()) publishLiveSession(id) }
      const sameSnapshot = (a, b) => a !== null && a.size === b.size && [...b].every(([id, value]) => a.get(id) === value)
      const syncBatches = snapshot => {
        const batches = []
        let sessions = []
        let removedSessionIds = []
        const envelopeBytes = encoder.encode('{"sessions":[],"removedSessionIds":[]}').length
        let bytes = envelopeBytes
        const flush = () => {
          if (sessions.length + removedSessionIds.length === 0) return
          batches.push({ sessions, removedSessionIds, body: `{"sessions":[${sessions.map(entry => entry[1]).join(',')}],"removedSessionIds":[${removedSessionIds.map(id => JSON.stringify(id)).join(',')}]}` })
          sessions = []
          removedSessionIds = []
          bytes = envelopeBytes
        }
        const append = (value, removal) => {
          const encoded = removal ? JSON.stringify(value) : value[1]
          const size = encoder.encode(encoded).length
          if (envelopeBytes + size > SYNC_BATCH_BYTES) throw new Error('单条会话信息过大')
          const list = removal ? removedSessionIds : sessions
          const comma = list.length === 0 ? 0 : 1
          if (bytes + comma + size > SYNC_BATCH_BYTES) flush()
          const target = removal ? removedSessionIds : sessions
          bytes += size + (target.length === 0 ? 0 : 1)
          target.push(value)
        }
        for (const [id, metadata] of snapshot) {
          if (acknowledgedSessions.get(id) !== metadata || uncertainSessions.has(id)) append([id, metadata], false)
        }
        for (const id of new Set([...acknowledgedSessions.keys(), ...uncertainSessions])) {
          if (!snapshot.has(id)) append(id, true)
        }
        flush()
        return batches
      }
      const scheduleSync = delay => {
        if (disposed || syncTimer || syncInFlight) return
        syncTimer = window.setTimeout(() => {
          syncTimer = 0
          void flushSessions()
        }, delay)
      }
      const flushSessions = async () => {
        if (disposed || syncInFlight) return
        syncPending = false
        const snapshot = new Map(sessionSnapshot(ctx).map(session => [session.id, JSON.stringify(session)]))
        if (sameSnapshot(blockedSnapshot, snapshot)) return
        blockedSnapshot = null
        syncInFlight = true
        let retry = false
        let failure = null
        try {
          for (const batch of syncBatches(snapshot)) {
            if (disposed) return
            for (const [id] of batch.sessions) uncertainSessions.add(id)
            for (const id of batch.removedSessionIds) uncertainSessions.add(id)
            const controller = new AbortController()
            syncController = controller
            const timeout = window.setTimeout(() => controller.abort(), SYNC_TIMEOUT_MS)
            try {
              const response = await fetch('synapse/api/sessions/sync', {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: batch.body, signal: controller.signal,
              })
              // Consume success AND error bodies before reusing the connection.
              await response.text()
              if (!response.ok) {
                const error = new Error(`会话同步失败（HTTP ${response.status}）`)
                error.retryable = response.status === 408 || response.status === 429 || response.status >= 500
                throw error
              }
              if (disposed || controller.signal.aborted) throw new Error('会话同步已中断')
              for (const [id, metadata] of batch.sessions) {
                acknowledgedSessions.set(id, metadata)
                uncertainSessions.delete(id)
              }
              for (const id of batch.removedSessionIds) {
                acknowledgedSessions.delete(id)
                uncertainSessions.delete(id)
              }
            } finally {
              window.clearTimeout(timeout)
              controller.abort()
              syncController = null
            }
          }
          syncRetryDelay = 1_000
        } catch (error) {
          if (disposed) return
          failure = error
          // Oversized local metadata and stable 4xx failures need a changed
          // catalog or an explicit reopen, rather than an endless request loop.
          retry = error.retryable !== false && error.message !== '单条会话信息过大'
          if (!retry) blockedSnapshot = snapshot
        } finally {
          syncInFlight = false
          if (!disposed) {
            if (failure !== null) {
              console.warn('Synapse:', failure.message)
              send('synapse:bridge-error', { message: failure.message })
            }
            if (retry) {
              scheduleSync(syncRetryDelay)
              syncRetryDelay = Math.min(syncRetryDelay * 2, 30_000)
            } else if (syncPending) scheduleSync(SYNC_DELAY_MS)
          }
        }
      }
      const syncSessions = () => {
        if (disposed) return
        syncPending = true
        scheduleSync(SYNC_DELAY_MS)
      }
      const resumeSync = () => {
        blockedSnapshot = null
        syncRetryDelay = 1_000
        window.clearTimeout(syncTimer)
        syncTimer = 0
        syncSessions()
      }
      const syncTheme = () => {
        const dark = document.body?.hasAttribute?.('data-ds-dark-theme') === true
        send('synapse:theme', { dark })
      }
      const syncCurrentSession = () => {
        syncSessions()
        syncLiveSessions()
        publishLiveSessions()
        if (!mapAlive()) return
        syncTheme()
        // The current Session goes first: the map opens that Session's
        // workspace as soon as the workspace list lands, instead of loading a
        // default workspace and then racing the switch.
        send('synapse:current-session', { session: currentSession(ctx) })
        send('synapse:workspaces', { workspaces: workspaceSnapshot(ctx), archivedSessionIds: archivedSessionIds(ctx) })
      }

      // --- locate a turn in the native conversation ------------------------
      // The dock is per Session, so a cross-Session jump moves the map out of
      // view: re-open its tab on the arriving Session once the surface mounts.
      let ensureTabTimer = 0
      const ensureMapTab = (sessionId, attempt = 0) => {
        window.clearTimeout(ensureTabTimer)
        ensureTabTimer = 0
        if (disposed) return
        // The dock keeps one surface per Session, so opening before the switch
        // lands would put the tab on the Session we are leaving.
        const mounted = typeof ctx.sidebarRight.mounted?.getSnapshot === 'function'
          ? ctx.sidebarRight.mounted.getSnapshot()
          : null
        if (mounted === null || mounted === sessionId) {
          try {
            ctx.sidebarRight.openTab(TAB_KIND)
            followMap = true
            return
          } catch { /* the arriving Session has no surface yet */ }
        }
        if (attempt >= 12) return
        ensureTabTimer = window.setTimeout(() => ensureMapTab(sessionId, attempt + 1), 120)
      }

      // Resolve the requested seq to the Chat node that renders it, page history
      // back when the turn is outside the loaded window, and scroll that node
      // into the conversation's own viewport.
      const scrollToSeq = (sessionId, seq) => {
        let loadRequested = false
        const tryScroll = attempt => {
          if (disposed) return
          const binding = ctx.sessions.binding(sessionId)
          let chat
          if (binding !== undefined) {
            try { chat = ctx.uiConversation.binding(sessionId).target('chat') } catch { chat = undefined }
          }
          if (chat === undefined) {
            if (attempt < 12) window.setTimeout(() => tryScroll(attempt + 1), 250)
            return
          }
          let key
          for (const node of chat.getSnapshot()?.nodes.values() ?? []) {
            if (node.anchorSeq === seq) { key = node.key; break }
          }
          if (key !== undefined) {
            const row = document.querySelector(`[data-chat-anchor-key="${CSS.escape(key)}"]`)
            if (row instanceof HTMLElement) {
              row.scrollIntoView({ block: 'start', behavior: 'smooth' })
              return
            }
          } else {
            // The requested turn may sit outside the loaded window; the jump
            // loader lives on the Session binding, not on the live record.
            const loadThrough = binding?.session?.loadThrough
            if (!loadRequested && typeof loadThrough === 'function') {
              loadRequested = true
              try { void loadThrough.call(binding.session, seq).catch(() => {}) } catch { /* keep retrying the anchor */ }
            }
          }
          if (attempt < 12) window.setTimeout(() => tryScroll(attempt + 1), 300)
          else if (key === undefined) send('synapse:bridge-error', { message: '没有在当前会话里找到这一轮，可能已超出可加载的历史范围' })
        }
        tryScroll(0)
      }

      const locateSession = (sessionId, seq) => {
        if (typeof sessionId !== 'string' || sessionId === '') return
        const current = currentSession(ctx)?.id
        if (current !== sessionId) {
          try { ctx.uiWorkspace.openSession(sessionId) } catch {
            send('synapse:bridge-error', { message: NO_SESSION })
            return
          }
          ensureMapTab(sessionId)
        }
        if (Number.isInteger(seq)) window.setTimeout(() => scrollToSeq(sessionId, seq), 250)
      }

      // --- components -------------------------------------------------------
      const onFrameLoad = () => {
        resumeSync()
        syncCurrentSession()
        send('synapse:map-opened')
      }

      function SynapseMapTab() {
        // A pane can hold the map in more than one tab occurrence; each iframe
        // joins the bridge on mount and leaves it on unmount.
        const frameRef = React.useRef(null)
        React.useEffect(() => {
          const node = frameRef.current
          if (node !== null) frames.add(node)
          return () => {
            if (node !== null) frames.delete(node)
            clearLiveSessions()
          }
        }, [])
        // The load handler runs even when the pane mounted after the browser
        // had already cached the page, so join the bridge here as well.
        const handleLoad = () => {
          const node = frameRef.current
          if (node !== null) frames.add(node)
          onFrameLoad()
        }
        return h('div', { className: 'dsh-synapse-tab' },
          h('iframe', {
            ref: frameRef,
            className: 'dsh-synapse-frame',
            src: MAP_SRC,
            title: '会话地图',
            onLoad: handleLoad,
          }),
        )
      }

      function MapGlyph({ size = 16, className } = {}) {
        return h('svg', { viewBox: '0 0 16 16', width: size, height: size, className, 'aria-hidden': 'true' },
          h('circle', { cx: 3.4, cy: 4.2, r: 1.6 }),
          h('circle', { cx: 12.6, cy: 4.2, r: 1.6 }),
          h('circle', { cx: 8, cy: 12.2, r: 1.6 }),
          h('path', { d: 'M4.9 4.9 7 11 M11.1 4.9 9 11' }),
        )
      }

      function SynapseHeaderButton() {
        return h('button', {
          type: 'button',
          className: 'dsh-synapse-header-button',
          'aria-label': '打开会话地图',
          title: '打开会话地图',
          onClick: () => {
            try {
              ctx.sidebarRight.openTab(TAB_KIND)
              followMap = true
            } catch (error) {
              console.warn('Synapse:', error instanceof Error ? error.message : error)
            }
          },
        }, h(MapGlyph))
      }

      // While the map is open it follows the Conversation: the dock keeps one
      // surface per Session, so a native switch lands on a surface without the
      // map tab and the panel would go blank. Track "the user keeps the map
      // open" from the tab inventory and re-open it on the arriving Session.
      const mapTabs = () => {
        try {
          const tabs = ctx.sidebarRight.openTabs?.getSnapshot?.()
          return Array.isArray(tabs) ? tabs.filter(tab => tab.kind === TAB_KIND) : []
        } catch { return [] }
      }
      let followMap = mapTabs().length > 0
      let unsubscribeTabs = () => {}
      let unsubscribeMounted = () => {}
      const mountedTab = ctx.sidebarRight.mounted
      if (typeof ctx.sidebarRight.openTabs?.subscribe === 'function') {
        unsubscribeTabs = ctx.sidebarRight.openTabs.subscribe(() => {
          // Open from the guide or a restored layout counts too: follow while
          // any copy is open, stop as soon as the user closes the last one.
          followMap = mapTabs().length > 0
        })
      }
      if (typeof mountedTab?.subscribe === 'function') {
        unsubscribeMounted = mountedTab.subscribe(() => {
          if (!followMap || disposed) return
          const sessionId = mountedTab.getSnapshot()
          if (typeof sessionId !== 'string' || sessionId === '') return
          if (mapTabs().some(tab => tab.sessionId === sessionId)) return
          ensureMapTab(sessionId)
        })
      }

      // --- registrations ----------------------------------------------------
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        title: () => '会话地图',
        guide: [{
          id: 'dsh-synapse-map',
          order: 72,
          title: () => '会话地图',
          description: () => '把会话、追问和分支铺成一张地图；点卡片在左侧对话里定位到那一轮。',
          icon: MapGlyph,
        }],
      }), 'synapse: right sidebar tab type')
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, SynapseMapTab),
      ), 'synapse: right sidebar tab body')
      ctx.effect(() => ctx.slots.inject('conversation.session.header.utilities', () =>
        ctx.slots.register({ name: 'conversation.session.header.utilities', id: TAB_ID, order: 10 }, SynapseHeaderButton),
      ), 'synapse: conversation header button')

      // --- messages ---------------------------------------------------------
      const onMessage = event => {
        if (event.origin !== location.origin || event.data?.source !== 'dsh-synapse') return
        if (event.data.type === 'synapse:map-ready') {
          syncCurrentSession()
          return
        }
        if (event.data.type === 'synapse:toggle-host-sidebar') {
          try {
            if (typeof ctx.layout?.toggleSidebar === 'function') ctx.layout.toggleSidebar()
          } catch { /* the host owns the sidebar */ }
          return
        }
        if (event.data.type === 'synapse:request-current') {
          send('synapse:map-visible')
          publishLiveSessions()
          syncTheme()
          send('synapse:current-session', { session: currentSession(ctx) })
          return send('synapse:workspaces', { workspaces: workspaceSnapshot(ctx), archivedSessionIds: archivedSessionIds(ctx) })
        }
        if (event.data.type === 'synapse:locate' || event.data.type === 'synapse:open-session') {
          locateSession(event.data.sessionId, Number.isInteger(event.data.seq) ? event.data.seq : undefined)
          return
        }
        if (event.data.type === 'synapse:activate-session') {
          // Bidirectional current-session sync: switch DSH's current session
          // and keep the map reachable on the arriving Session's dock.
          try { ctx.uiWorkspace.openSession(event.data.sessionId) } catch { send('synapse:bridge-error', { message: NO_SESSION }) }
          ensureMapTab(event.data.sessionId)
          return
        }
        if (event.data.type === 'synapse:archive-session') {
          // One archive set only: archive through the Workspace action so DSH's
          // sidebar and this map agree, then acknowledge the request so the map
          // can hide the card instead of silently diverging (#21 / #19).
          const sessionId = event.data.sessionId
          const requestId = event.data.requestId
          if (typeof sessionId !== 'string' || sessionId === '') return
          if (typeof ctx.workspaces.archiveSession !== 'function') {
            return send('synapse:bridge-error', { requestId, message: '当前 DSH 版本不支持归档接口' })
          }
          Promise.resolve()
            .then(() => ctx.workspaces.archiveSession(sessionId))
            .then(() => {
              send('synapse:archived-session', { requestId, sessionId })
              send('synapse:workspaces', { workspaces: workspaceSnapshot(ctx), archivedSessionIds: archivedSessionIds(ctx) })
            })
            .catch(error => {
              send('synapse:bridge-error', { requestId, message: `DSH 归档失败：${error instanceof Error ? error.message : String(error)}` })
            })
          return
        }
        if (event.data.type === 'synapse:fork-session') {
          const atSeq = Number.isInteger(event.data.atSeq) ? event.data.atSeq : undefined
          ctx.sessions.fork({ sessionId: event.data.sessionId, atSeq, increaseTitle: true }).then(id => {
            const snapshot = ctx.sessions.list.getSnapshot()
            send('synapse:forked-session', { requestId: event.data.requestId, session: { id, title: snapshot.byId[id]?.displayTitle ?? 'DSH 分支' } })
          }).catch(() => { send('synapse:bridge-error', { message: 'DSH 分支创建失败，请确认源会话已经完成当前轮次' }) })
          return
        }
        if (event.data.type === 'synapse:send-message') {
          const text = typeof event.data.text === 'string' ? event.data.text.trim() : ''
          if (text === '') return send('synapse:bridge-error', { requestId: event.data.requestId, message: '消息不能为空' })
          prompt(event.data.sessionId, text).then(() => {
            send('synapse:message-sent', { requestId: event.data.requestId, sessionId: event.data.sessionId })
          }).catch(error => {
            send('synapse:bridge-error', { requestId: event.data.requestId, message: error instanceof Error ? error.message : 'DSH 消息发送失败' })
          })
          return
        }
        if (event.data.type === 'synapse:create-session') {
          const workspaceId = typeof event.data.workspaceId === 'string' && event.data.workspaceId !== '' && event.data.workspaceId !== 'dsh-ungrouped' ? event.data.workspaceId : undefined
          const cwd = typeof event.data.cwd === 'string' && event.data.cwd !== '' ? event.data.cwd : undefined
          const create = workspaceId === undefined ? ctx.sessions.create(cwd === undefined ? {} : { cwd }) : ctx.sessions.create({ workspaceId })
          create.then(id => {
            const snapshot = ctx.sessions.list.getSnapshot()
            send('synapse:created-session', { requestId: event.data.requestId, session: { id, title: snapshot.byId[id]?.displayTitle ?? '新会话', cwd: snapshot.byId[id]?.cwd ?? cwd ?? null } })
          }).catch(() => { send('synapse:bridge-error', { requestId: event.data.requestId, message: 'DSH 会话创建失败，请先在 DSH 选择工作目录' }) })
        }
      }

      // Follow DSH's live theme switch: body[data-ds-dark-theme] is the web
      // client's dark-mode signal, mirrored into the map iframe via synapse:theme.
      const themeObserver = typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(() => syncTheme())
      if (themeObserver !== null && document.body) {
        themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
      }
      const unsubscribeSessions = ctx.sessions.list.subscribe(syncCurrentSession)
      const unsubscribeWorkspaces = ctx.workspaces.list.subscribe(syncCurrentSession)
      window.addEventListener('message', onMessage)
      ctx.effect(() => () => {
        disposed = true
        window.clearTimeout(syncTimer)
        window.clearTimeout(ensureTabTimer)
        unsubscribeTabs()
        unsubscribeMounted()
        syncController?.abort()
        window.removeEventListener('message', onMessage)
        themeObserver?.disconnect()
        unsubscribeSessions()
        unsubscribeWorkspaces()
        clearLiveSessions()
        acknowledgedSessions.clear()
        uncertainSessions.clear()
        frames.clear()
        style.remove()
      }, 'synapse: web workspace switch')
    }
    return module.exports
  },
})
