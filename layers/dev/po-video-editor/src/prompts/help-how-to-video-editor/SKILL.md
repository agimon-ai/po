---
name: help-how-to-video-editor
description: Maintain the HyperFrames video-editor service contract, Studio lifecycle, Author integration and preview bridge.
---

# Maintain po-video-editor

Inspect Help diagnostics, relevant session telemetry and the Studio output in a refused call's message before proposing a repair. Help is not authorization to change configuration, install packages or restart shared processes.

Behaviour lives in the `po/video-editor` service contract: case-insensitive `.hyperframes.html` path admission inside the session checkout through `po/fs`, verifying a regular workspace `index.html` without implicit stub creation, one loopback-bound Studio child process per project folder (isolated in `src/services/studioHost/index.ts`, killed with the plugin, and rejecting non-loopback or mismatched project readiness), frame and still rendering through Studio's thumbnail route, read-only lint, confined render in `renders/`, and theme staging in `theme/theme.css`. The namespace and session API only validate inputs, enforce session and run lifetime, and detach results.

A workspace opts into a theme with `metadata.videoEditor.theme` in `.po/workspaces.yaml`: one workspace-relative `.css` path, resolved through the workspace registry. The registry caches that file, so an edit applies after a workspace reload; a session reload does not re-read it. It must be plain browser CSS because HyperFrames has no Tailwind.

Author integration is soft. The server follows `PO_AUTHOR_CONTRACT` and registers canvas type `hyperframes` when Author is present, which discloses `codemode-how-to-author-hyperframes` only while such a canvas is open. The browser fills `author.canvas-type` (agent tool `video_context` and default `VideoPreviewPanel`) and `help.guides`. The panel keeps `sandbox="allow-scripts"` (opaque origin `"null"`, outbound `postMessage` `"*"`), validates loopback Studio preview URLs, draws stage annotations with Author's active tool, attaches `/frame` PNG bytes as evidence, and hands them to Author as timed candidates. Browser plugins never import `@agimon-ai/po-author`.

Studio writes rendered frames to a `.thumbnails/` folder beside the composition (cache, safe to delete). `render`, `stills` and `theme` write `renders/`, `stills/` and `theme/` there and refuse symlinked directories or targets.

Paths are workspace-relative, or `artifact:<relative>` inside the session artifact folder the host chose; new session videos go in `artifact:videos/<name>/{<name>.hyperframes.html,index.html}`, and repository videos keep workspace paths. The browser fills `artifacts.source` with a Videos section (compositions anywhere, MP4s under `videos/<name>/renders/`). The panel's Render MP4 uses `POST /render`, `GET /render?path=` and `POST /render/cancel`; the job lives in the service for the session's lifetime, keyed by path and a browser-made `jobId`, so a reload restores its status and a host restart reports it lost. Edit in Studio opens `studioUrl`; Author follows HTML changes through `onSourceChanged`, asking first when the person has unsaved edits.

HyperFrames is pinned to `0.9.74`. Studio sends `frame-ancestors 'self'`, so it opens in its own tab. Its preview page, requested cross-site, is restricted to playback controls and `state` reports, which is what the panel's protocol-v1 bridge uses. Re-verify these facts before upgrading.

Run the package's Nx lint, typecheck, build and test targets after edits, and Po lint preflight over changed files. Report source checks separately from live behaviour and rendered UI evidence.
