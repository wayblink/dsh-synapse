# dsh-synapse

[English](README.md) · [中文](README.zh-CN.md)

> A conversation map for DeepSeek Harness — every follow-up and branch on one canvas.

`dsh-synapse` turns a DSH session into a map you can pan, zoom, drag and fold. Each real question becomes a card, each fork becomes a branch, and the longest chain is pinned to the center axis so a long thread never turns into a pile.

The map opens as a tab in the DSH right sidebar: the native conversation stays on the left, fully working, and clicking a card jumps the conversation to that turn. DSH session logs remain the only source of truth — Synapse stores layout and short previews, never a copy of your conversations.

![The session map docked in the DSH right sidebar](docs/images/map.png)

*The main line holds the center axis; side branches alternate left and right, with a minimap for the whole graph.*

## Features

- **A map that reads like a thread.** The longest root-to-leaf chain becomes the trunk and is pinned to the center axis; branches fan out alternately to the right and left (`+1`, `-1`, `+2`, …), and the canvas keeps symmetric margins so the trunk really sits in the middle. Inside a branch, the first child continues that branch's column, so a detour stays readable instead of scattering.
- **Scoped on purpose.** The toolbar's scope control decides how much of the session tree the canvas draws; switching scope keeps the camera, zoom and card positions.
- **Three arrangements.** Vertical (default: turns go down, branches side by side), horizontal (turns go right, branches stacked) and serpentine (cards wrap at the pane width and scale to fill it, so a long conversation stops extending to the right forever). Switching re-lays out the canvas and clears manually dragged positions.
- **Minimap with a viewport indicator.** A small overview shows the whole graph and where you are in it, follows the camera, and can be dragged to move around. Its visibility toggles between 小地图 and 收起, and the state is remembered in this browser.
- **Fold a subtree.** The **−** control hides a card's descendants, including children already folded; **+** brings them back with their own fold state and manually dragged positions intact.
- **Click through to the conversation.** A card click activates its session in the native pane and scrolls to that turn. A turn outside the loaded window is paged back before scrolling; if it cannot be reached, you get a message instead of silence.
- **List or map.** One toolbar button flips to a flat, indentation-based branch list with each card's status and answer preview — useful when a session is wide and a list is simply faster to scan.
- **Canvas that behaves.** Drag cards, pan with Space + drag or the middle button, zoom with Ctrl/⌘ + wheel (20 %–400 %). Card text keeps native scrolling and text selection; a drag only starts after the pointer moves five pixels.
- **Docked, not an overlay.** The right column pushes the conversation aside instead of covering it; resize it from the panel edge. The canvas follows DSH's light/dark theme and reduces motion when the system asks for it.
- **Status at a glance.** Cards carry their own status — answered, generating, waiting for input, failed, canceled or unanswered — and the active path is marked as the current branch.

## Install

Requirements: Node.js `22.19.0` or newer, and DeepSeek Harness. The plugin declares no `engines.dsh` range because it calls Host and Client APIs directly (this checkout is developed against DSH `0.2.2-rc.5`); a DSH upgrade that changes those APIs needs a matching plugin update.

The built frame and client bundle are committed, so a checkout runs as-is. Install it as a local link:

```sh
git clone https://github.com/wayblink/dsh-synapse.git
cd dsh-synapse
dsh plugin --profile desktop add link:$PWD
```

Pick the profile you actually run: `desktop` for the desktop app, `web` for `dsh web`. The app's plugin page works too — point **Add plugin** at this directory. Restart DSH afterwards; for `dsh web`, restart the process and refresh the page. A wrong profile does not error — the map icon simply never appears, so if nothing shows up, check the profile first.

This repository is the `wayblink` fork of [liangmianya/dsh-synapse](https://github.com/liangmianya/dsh-synapse), where development continues (current version 0.6.0). `origin` points at this fork; the original repository is kept as the `upstream` remote.

## Usage

Open the map from the map icon in the conversation header, or from the **会话地图** card in the right-sidebar guide. The column pushes in; the native conversation stays on the left.

- **Scope.** The toolbar's scope control changes how much of the tree is drawn; the camera and card positions stay put.
- **Layout.** The layout icons switch between vertical, horizontal and serpentine. **···** holds fit-to-canvas, automatic layout and shortcut help.
- **View.** **列表** flips to the flat branch list; **地图** flips back.
- **Locate.** Click a card to jump the native conversation to that turn. **定位** centers the last selected card.
- **Fold.** **−** collapses a subtree, **+** expands it, and both keep the other side's state.
- **Navigate.** Wheel pans; Shift + wheel pans horizontally; Ctrl/⌘ + wheel zooms at the pointer. Drag a card by its title or handle; Space + left drag or middle drag pans the canvas.
- **Resize.** Drag the column edge to change the map's width; the canvas reflows without losing the camera.

| Shortcut | Action |
|---|---|
| `Space` + drag, middle drag, empty-space drag | Pan the canvas |
| Wheel / `Shift` + wheel | Pan vertically / horizontally |
| `Ctrl` / `⌘` + wheel | Zoom at the pointer |
| Drag a card title | Move the card |
| `+` / `−` / `0` | Zoom in / out / reset to 100 % |
| `Shift` + `1` / `Shift` + `2` | Fit current scope / fit selected card |
| `F` | Center the selected card or the current turn |
| `Esc` | Cancel a gesture or camera animation, close menus and dialogs |
| `?` | Shortcut help |

Map shortcuts only apply while the map has focus and no input or dialog is open. The map owns no session data and never sends a message.

## Configuration

The plugin is inserted through the profile's `cordis.patch.yml`. Override its row (`id: synapse`) in your own patch; a DSH patch replaces the row's complete `config`, so restate every value that must stay active.

| Key | Default | Description |
|---|---|---|
| `dataFile` | `$DSH_HOME/synapse/workspaces.json` | Canvas metadata persistence file |
| `autoProjection` | `true` | Project committed DSH session events into cards automatically |
| `projectionWorkspaceTitle` | `DSH 任务` | Title of the automatically projected workspace |
| `trustedHosts` | `[]` | Extra host or `host:port` values accepted by the Host check; `localhost` and `127.0.0.1` are always accepted |

```yaml
- id: synapse
  config:
    dataFile: !!js dshHomePath('synapse/my-workspaces.json')
    autoProjection: true
    projectionWorkspaceTitle: My tasks
    trustedHosts: ['example.com']
```

Add the public hostname to `trustedHosts` when DSH is exposed on a LAN or behind a reverse proxy. Sub-path deployments work too: start DSH with the prefix in `--public-url`, and let the proxy strip it.

```nginx
location /dsh/ {
    proxy_pass http://127.0.0.1:3080/;
}
```

Open the public URL with its trailing slash (`dsh web --public-url https://example.com/dsh/`); the trailing slash in `proxy_pass` is what removes `/dsh/` before forwarding.

## How it works

**Projection.** With `autoProjection` on, committed DSH session events are grouped by working directory and projected into a session map. One card is one real question and the answer that follows it; the runtime-context snapshot and skill-catalogue messages the harness writes itself are skipped, so they neither take a card nor steal the answer. Forked sessions attach at the durable DSH fork boundary, and cards keep a 280-character preview while the body stays in the DSH log.

**Layout.** The trunk is computed as the deepest card's chain back to its root (ties keep the earlier card in snapshot order, so the axis is stable across reloads). The trunk holds lane 0, side branches take alternating lanes, and the drawing area is padded symmetrically so the main line lands in the middle of the painted graph. Manual drags are stored as visual metadata only; they never affect lineage.

**Storage.** `$DSH_HOME/synapse/workspaces.json` holds the per-session view — scope, layout, camera, card positions and fold state — plus branch anchors and previews. Delete it and you lose the arrangement, not the conversations; uninstall the plugin and the file stays, so reinstalling restores the canvas. Writes are guarded by a cross-process lock.

**Layout in the host frame.** In host-data mode (civil's sidebar session map) each node is one card and the picture is a real tree: leaves take consecutive slots in depth-first order, an inner node sits between its children, and a level is one aligned row (one column when horizontal). Every subtree owns a contiguous span and sibling spans never interleave, so no two edges in the same level can swap order — the mechanical reason a line no longer runs from the far right across to the far left. Serpentine still drops tree geometry on purpose, wrapping into a document-like grid; crossings are the price of that choice. Levels are also sized by the tallest card in them instead of a fixed step.

**Host integration.** The sidebar tab body is an iframe of the plugin's own `/synapse/?embed=1` page, not of the DSH app, so it needs no second session controller or auth state. Theme and dark mode arrive over a `postMessage` bridge, a card click posts `synapse:locate`, and the bridge opens the session and scrolls the matching anchor into view. Because the dock stores its layout per session, a cross-session jump reopens the tab on the arrived session.

**What it does not touch.** Synapse adds no system prompt, no tool schema, no provider routing and no request-context content, so an already-reusable KV prefix stays reusable. It does not start a second web server or a second agent runtime.

## Limitations

- **API coupling.** Both halves call DSH Host and Client APIs directly. `snapshotEvents()` is already marked deprecated upstream, and the client must own a `SessionReference` before sending; a DSH release can require a plugin release.
- **One instance per profile.** Two DSH web processes sharing one profile write the same `workspaces.json`. A lock and external-change warnings exist, but last-writer-wins replacement is still possible.
- **Wrong profile is silent.** Installing into a profile the app does not use produces no error; the map entry simply never appears.
- **Legacy pairing.** During v3 migration, old tool records pair calls and results by order; live events pair by `callId`.

## Development

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm run build     # node --check on the sources + build the frame
corepack pnpm test          # node --test test/*.test.js
```

The `test/` directory is for development and CI and is not listed in `package.json` `files`, so an installed plugin does not ship it. Tests target behavior and resource limits — camera and load, projection, store locking, sub-path deployment, body budgets — rather than fixed internal shapes.

## License

[MIT](LICENSE)
