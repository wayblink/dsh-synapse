# Development and release guide

This document covers local validation, package inspection, GitHub Actions, and npm release automation for maintainers.

## Requirements

- Node.js `>= 22.19.0`
- DeepSeek Harness `>= 0.1.7-rc.2` for integration runs; the test suite itself installs no Harness
- pnpm through Corepack
- A checkout of this repository

## Local workflow

Install with the lockfile:

```powershell
corepack pnpm install --frozen-lockfile
```

Validate JavaScript syntax:

```powershell
corepack pnpm run build
```

Run the full test suite:

```powershell
corepack pnpm test
```

Inspect the package archive:

```powershell
corepack pnpm pack
npm pack --dry-run --json
```

The package has no transpilation step. `build` syntax-checks the browser sources and generates the standalone host-data frame in `dist/frame/` (`index.html`, `frame.js`, `frame.css`, `protocol.json`). The generated files are committed so civil-forest can copy a fixed frame version without installing or running the DSH plugin.

## Host-data frame

`dsh-synapse/frame` exports `dist/frame/index.html`. The frame speaks the version 1 `SessionMapSnapshot` protocol, accepts data only from `window.parent` at the same origin, and never calls DSH APIs or starts the DSH projection poll. The parent owns session data and selection; the frame owns camera, layout, collapse and list state and reports changes through `map:view-changed`.

The host layout (`layoutHostCards`) is a tidy layered tree: leaves take consecutive slots in depth-first order, an inner node is centred between its first and last child, and each level is one row (or column) as tall as the tallest card on it. Contiguous, non-overlapping subtree spans are what keep two edges of the same level from swapping order, so the picture cannot produce a line running from one side of the map to the other. Serpentine mode deliberately ignores the tree and wraps into a grid. Connectors follow the layout direction (bottom-to-top when vertical, right-to-left when horizontal); the DSH canvas passes no hint and keeps its dominant-delta anchoring.

Run the optional real-browser smoke probe (Chrome/Chromium; set `CHROME_PATH` when needed):

```powershell
node scripts/smoke-host-frame.mjs
```

It serves the four generated assets on a temporary loopback port, drives the ready/init handshake, checks fixed card sizes and plain-text rendering, verifies stale epoch/revision rejection and full-snapshot replacement, and asserts that the iframe requests no resource beyond its initial HTML/CSS/JS.

## GitHub Actions

Three workflows live under `.github/workflows/`.

### Pull request tests

`pr-tests.yml` runs for pull requests targeting `main` when they are opened, reopened, updated, or marked ready for review.

The workflow:

1. Checks out the pull request revision.
2. Installs pnpm 10 and Node.js 22.19.0.
3. Runs `pnpm install --frozen-lockfile`.
4. Runs `pnpm run build`.
5. Runs `pnpm test`.

A per-PR concurrency group cancels obsolete runs after a newer commit arrives.

### Main branch tests

`main-tests.yml` runs for every push to `main`, including direct commits and merged pull requests. It executes the same frozen installation, build validation, and full test suite.

### npm publishing

`npm-publish.yml` runs for pushed tags matching the broad GitHub pattern `v*.*.*`. The job then validates the tag strictly before publishing.

Accepted forms include:

```text
v0.4.0
v0.4.0-rc1
v0.4.0-rc.2
```

The tag without the leading `v` must exactly equal `package.json.version`. A mismatch fails before installation or publication.

| Version | Git tag | npm dist-tag |
|---|---|---|
| `0.4.0-rc1` | `v0.4.0-rc1` | `next` |
| `0.4.0` | `v0.4.0` | `latest` |

Every release tag reruns installation, build validation, and the complete test suite before calling `pnpm publish`.

## Configure npm authentication

Create a GitHub Actions repository secret named `NPM_TOKEN` in the repository where the tag workflow will run:

```powershell
gh secret set NPM_TOKEN --repo OWNER/dsh-synapse
```

The token's npm account must have permission to create or publish the public, unscoped `dsh-synapse` package. The workflow passes the secret to the publish step as `NODE_AUTH_TOKEN`; pull request and ordinary test workflows never receive it.

## Release checklist

1. Confirm the full test suite passes on `main`.
2. Update `package.json.version` to the intended release version.
3. Commit and merge the version change.
4. Create a matching tag on that commit.
5. Push the tag.
6. Confirm the **Publish to npm** workflow passes.
7. Verify the npm dist-tag:
   - prerelease versions use `next`
   - stable versions use `latest`

Example stable release:

```powershell
# package.json already contains 0.4.0
git tag v0.4.0
git push origin v0.4.0
```

Example prerelease:

```powershell
# package.json already contains 0.4.0-rc1
git tag v0.4.0-rc1
git push origin v0.4.0-rc1
```

## Publication failure conditions

The publish job stops without publishing when:

- the tag is not a supported version form;
- the tag and `package.json.version` differ;
- frozen installation fails;
- syntax validation or tests fail;
- `NPM_TOKEN` is missing, expired, or lacks package permissions;
- npm rejects the package name or an already-published version.

## Documentation

- [Chinese user guide](zh-CN/README.md)
- [English user guide](en/README.md)
- [Architecture and runtime boundaries](architecture.md)
- [Project overview](../README.md)
