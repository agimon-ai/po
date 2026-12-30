---
name: po-self-verify
description: Run a repository build of Po as an isolated test instance beside the stable npm-installed po, then verify a change in the browser or on a native client. Use when Po is changing its own code and the change needs to be seen running, without touching the stable ~/.po home, its ports, or its login.
---

# Verify Po's own changes beside the stable install

The stable npm-installed `po` owns `~/.po`, port 7533 (web console) and port 7534 (headless server). A named checkout environment owns `<checkout>/.po/<name>`. Defaults are dev 7633/7634, test 7733/7734 and staging 7833/7834. Occupied named-environment ports fail instead of falling back. The staging name is local and does not deploy the hosted staging site. They never share writable state. Run this flow only in the isolated checkout, not the original checkout or real `~/.po`.

## Build

Build the affected packages and their required dependencies before running the test instance. Avoid concurrent checkout builds or syncs while another test instance is running.

## Sync and run the test instance

From the isolated repository root, use the updated command binaries:

```
po sync --environment test
po-web --environment test
```

`po sync --environment test` performs isolated sync without starting the console. Standalone `po-web --environment test` starts the test console. These updated installed binaries discover the checkout from the working directory. For safe rollout verification before updating installed binaries, invoke the isolated checkout's built entrypoints instead, such as `node packages/cli/po-cli/dist/bin/cli.mjs sync --environment test`.

Start the console as a background runner (see `@skill:codemode-how-to-runner`). Open `http://127.0.0.1:7733` and check the change with the `playwriter` skill.

Named environments:

- Require a valid checkout and set `PO_ENVIRONMENT`, `PO_CHECKOUT_ROOT`, `PO_CHECKOUT_PACKAGES`, `PO_HOME=<checkout>/.po/<name>` and `PI_CODING_AGENT_DIR=<home>/agent`.
- An explicit `--environment <name>` replaces inherited home settings with the selected checkout home. Incomplete or invalid inherited context fails closed. Only `dev`, `test` and `staging` are accepted.
- Select checkout-owned packages, web client and server through validated local mappings. Configuration and selections come from that home's files, with the ordinary validated workspace rules. Plain launches continue using stable state.
- Build mapped selections through the local build pipeline and track their source stamps. Failed builds stay unsynced rather than falling back to npm.
- Pass only validated isolation values through sanitized local-build environments. Switching environments in one checkout resets inherited harness state.
- Read listener settings once at startup. The named defaults can be overridden by `web.port` and `web.headlessPort` in that home's `config.yaml`; command-line port overrides take precedence. Occupied selected ports fail, so never stop another environment to free them.
- Keep reviewed baseline `config.yaml` and `presets.yaml` files shareable. The current `.po/test/config.yaml` is an exception: it stays ignored and unchanged until reviewed because it contains personal settings. Never commit personal paths, account data or generated state.

## Reload without changing environments

Rebuild the edited package, then use the existing explicit package reload. Refresh selection separately after changing presets, domains or profiles. Shared-scope reload still needs the person's consent. Checkout source watching is off by default; set `server.watchPackages: true` in the environment configuration to enable it.

Reload uses the selected home's configuration and keeps its identity. Supervised process recycling also preserves it, but active work may defer recycling. Report package reload, selection refresh and recycle results separately; process health alone proves none of them. Listener ports are launch-only. Provider/MCP changes that require a new session still require one. Launcher or presentation-process code may require restarting that owned process; do not stop a shared server silently.

Verify web/server/sync process arguments and resolved extension realpaths, not only the native client manifest. Do not run state-writing stable `po` commands as part of this flow, and do not read or modify the real stable home to obtain verification evidence.

## Check isolation

```
lsof -nP -iTCP:7733 -iTCP:7734 -sTCP:LISTEN
```

Confirm the running test processes use the isolated checkout and its `.po/test` home. Never set `PO_HOME=~/.po` with a named environment or work around the validation failure.

## Web plugin dev loop

`PO_WEB_PROXY_TARGET=http://127.0.0.1:7734` points the Vite dev server at the test headless server. Vite itself binds 7534 (`packages/clients/po-web/vite.config.ts`), which can collide with a stable headless server. Use the built test console on 7733 rather than stopping or changing the stable instance.

## Native clients

```
pnpm --filter @agimon-ai/po-native ios
pnpm --filter @agimon-ai/po-native android
pnpm --filter @agimon-ai/po-native ios:adhoc
```

The native app id stays `ai.agimon.po`, so a test build replaces the stable app on that simulator or device. Pair it with the test console on 7733, and reinstall the stable app when you are done.

## Teardown

Always tear down in `finally`, including partial startup failures. Before sending signals, verify each process belongs to this run using its launch handle, arguments and isolated home. Stop the runner with SIGINT, wait a bounded interval, then terminate only its own remaining child and await exit.

Stop the test home's logsink before removing that home: run its `po-logsink stop --global` CLI with the same isolated HOME and USERPROFILE, from that home, without inherited `PO_*` or `LOG_SINK_*` overrides. Check ownership first: never stop the stable collector or a pre-existing shared collector. Surface cleanup failures and retain the home for diagnosis if collector teardown fails.

After explicit approval to reset state, remove only the run-owned isolated environment's generated files. Preserve its tracked `config.yaml` and `presets.yaml`, and never remove a pre-existing shared home. Never remove or alter the stable `~/.po` home.
