# @agimon-ai/po-cloudflare-kit

Use Node 24 or newer. For the standard self-hosted Worker install @agimon-ai/po-cloudflare instead. This kit is for custom Workers and trusted build-time plugins.

Call buildCloudflare from /build with an absolute app root, stage name, parsed Wrangler config, and gateway, objects and spreadsheets entry paths. The optional worker entry combines gateway and objects for local tests. The build replaces dist, writes three Wrangler JSON files and deploy-manifest.json, and never deploys. See the [sample](https://github.com/agimon-ai/po/tree/main/tests/po-cloudflare-sample) for a route and settings panel. Compile each source plugin first and list its directory in plugins. Do not accept untrusted package paths.

The /host entry is Worker source for the kit bundler, not a Node runtime. Only the methods listed in tests/contracts.test.mjs are supported overrides. Resolve /wrangler and /container/Dockerfile as files. Worker budgets are available under /testing/budgets/*.json. The /testing helpers are for integration tests, not runtime imports.

Use the same Po and tool versions as the kit. The build checks package versions before cleaning output. Build the kit before running its contract tests. After reviewing an intentional API revision, regenerate the snapshot with node tests/contracts.test.mjs --write.
