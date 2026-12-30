# Proof: Cloudflare Edge Execution and Parity Boundaries

[Back to Proof Library](index.md)

- **Tested revision:** `c1d968253`
- **Capabilities:** `packages/cli/po-cloudflare`, `parityPolicy.ts`, `po-deploy` (Alchemy)

## Prerequisites

- Repository checkout with `packages/cli/po-cloudflare/src/composition/parityPolicy.ts`.

## Reproduction steps

1. Run `node scripts/generate-reference-docs.mjs --check` to verify `docs/reference/platforms.md` matches `parityPolicy.ts`.
2. Inspect `packages/cli/po-cloudflare/src/composition/parityPolicy.ts` for explicit edge exclusions.
3. Verify `*.edge.ts` module exports match their corresponding `*.ts` modules during `pnpm typecheck`.

## Expected vs observed output

- **Expected:** Edge builds compose the core runtime on Cloudflare Workers and Durable Objects while explicitly excluding local-only capabilities.
- **Observed (static code + generator verification):** `parityPolicy.ts` excludes local stdio MCP, local `po-lint`, local `po-sandbox`, computer use, and host-owned auth.

## Negative failure case

- Mutating `parityPolicy.ts` without regenerating `docs/reference/platforms.md` causes `node scripts/generate-reference-docs.mjs --check` to exit non-zero with a deterministic drift report.

## Known limitations

- Po does **not** claim universal Cloudflare Workers parity for local host tools. External live Cloudflare deployments are not executed in deterministic CI.
