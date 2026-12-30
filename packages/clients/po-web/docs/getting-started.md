# Getting started

Po Web serves the browser interface and forwards session traffic to `po-server`. It normally starts and supervises that headless process for you.

## Start

The web-only path requires macOS or Linux and Node.js 24 or newer. Install the CLI as well as Po Web: it provides `po` and `po-server`. Follow [Install and launch](https://github.com/agimon-ai/po/blob/main/README.md#install-and-launch) for setup.

```bash
po-web
```

Open the URL Po Web prints. If the UI port is busy, use a free one with `--port`, for example `po-web --port 7535`. The headless child normally uses port `7534`; if that port is occupied, Po Web starts its own authenticated child on an available port instead of attaching to an unknown process. Its per-launch credential is written to a private temporary file and never embedded in browser assets.

Open a workspace session and check that it appears in the session list and opens in the conversation view. If no usable model is offered, follow [provider recovery](https://github.com/agimon-ai/po/blob/main/docs/guide/using-po.md#diagnosis-and-recovery).

## Attach to an existing server

You need `mktemp` and `openssl`. Create the token outside the repository and keep it private. The upstream port in this example must be free:

```bash
token_file="$(mktemp)"
(umask 077; openssl rand -base64 32 > "$token_file")
printf '%s\n' "$token_file"
po-server --auth-token-file "$token_file" --name work --web 7534
```

In another terminal, replace the placeholder with the first terminal’s printed token path and use a free presentation port:

```bash
token_file='/path/to/private/token'
po-web --headless-url http://127.0.0.1:7534 --headless-token "$(cat "$token_file")" --port 7535
```

Open the URL Po Web prints and confirm you can open the standalone server’s `work` session. If it is missing, check the upstream URL and token path. The `po-server` token-file option keeps its token out of that process's arguments; `po-web --headless-token` does expose the supplied value in the presentation process's argument list. Prefer automatic child startup when you do not need a separately managed server. An explicit upstream URL or token disables child ownership.

Keep both listeners on loopback. Publishing `--host 0.0.0.0` is not a substitute for authenticated remote access. Read [Remote security](security.md) before connecting another device.

`po-web --help` lists current port, host, assets, and upstream options. `--assets` or `PO_WEB_DIST` selects a built SPA directory.

## Develop

Build the required local packages first. With ports `7533`, `7534`, and `7535` free, start the presentation proxy on `7533` and reserve `7534` for Vite:

```bash
po-web --port 7533 --headless-port 7535
```

In a second terminal, from `packages/clients/po-web`:

```bash
PO_WEB_PROXY_TARGET=http://127.0.0.1:7533 pnpm dev
```

Open the URL Vite prints. Open a workspace session and check the browser Network panel: `GET /api/workspaces/<workspace-id>/sessions` through Vite should return `200` and list that session. The shell or public `/api/health` alone is not a pass. Vite proxies to Po Web, which supplies the headless credential server-side. Do not put a token in browser assets. If this fails, use the [packaged attach path](#attach-to-an-existing-server).

Browser source can hot reload; server changes need a rebuilt owning package and a supported reload or a new session.

For an isolated checkout launch, build the local packages, run `po sync --environment test`, then `po-web --environment test`. One of `dev`, `test`, `staging` or `local` selects its own `<checkout>/.po/<name>` home, with no fallback to stable package builds. Set `web.port` and `web.headlessPort` in that home's `config.yaml` for distinct listeners. Explicit port flags override these settings; otherwise named defaults are dev `7633`/`7634`, test `7733`/`7734`, staging `7833`/`7834`, local `7933`/`7934`. Occupied selected ports fail without fallback. Plain launches retain `7533`/`7534`. The staging name is local and does not deploy the hosted staging site. Listener settings apply on the next launch, not during reload.

Checkout package-source watching defaults off. Set `server.watchPackages: true` to enable it, or rebuild and explicitly reload the owning package. Use selection refresh for changed presets, domains or profiles. Reload and supervised recycling retain the selected environment; active-work safety gates may defer recycling. Provider/MCP changes that require opening a new session still require one.

Verify a package change from the repository root:

```bash
pnpm nx run-many -t lint,typecheck,build,test -p @agimon-ai/po-web
```

See [Architecture](architecture.md), [Web plugins](plugins.md), and [Package APIs](package-apis.md) for extension work.
