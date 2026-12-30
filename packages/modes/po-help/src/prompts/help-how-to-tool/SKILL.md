---
name: help-how-to-tool
description: Author direct Po tools with defineServerTool or defineTool, take code-mode contracts from @agimon-ai/po-core/codemode without depending on @agimon-ai/po-codemode, apply single-owner model output trimming with boundToolText and forModel, keep safety caps separate, and verify with assertToolContract.
---

# Author a Po tool

Use this guide when adding or updating a direct tool in any Po package, whether or not a code-mode namespace also exposes it. For namespace authoring and tool withdrawal, see `help-how-to-codemode-plugin`.

## Choose the tool helper

Import tool helpers from `@agimon-ai/po-core/pluginAbi`:

- `tool/<name>.server.ts`: default-export `defineServerTool(...)` for a native headless server tool handed to the host untouched.
- `tool/<name>.ts`: default-export `defineTool(...)` for a portable plugin tool that runs without Node-only host services.

Keep the parameter schema closed (`Type.Object({ ... }, { additionalProperties: false })`) so callers cannot inject extra keys such as `invocation`.

## Read a service in a tool

A tool that needs a service passes an Effect to `defineServerTool` that yields the contract and returns the tool object. The build checks the read against the folder's scope. Yield `PoInvocation` too and run each call with `invocation.runExit(program, { signal })`. Resolve an optional service inside `execute` with `scope.resolve`, not once at build time. The `scaffold-po-effect-service` feature generates a working example, and [dependency injection and lifecycle](../help-how-to-create-plugin/SKILL.md) has the rules for roots and contracts.

```ts
import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { defineServerTool, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect, Exit } from 'effect';

export default defineServerTool(
  Effect.gen(function* () {
    const service = yield* NOTES_CONTRACT;
    const invocation = yield* PoInvocation;
    return {
      name: 'notes_read',
      label: 'notes_read',
      description: 'Read one note.',
      parameters: Params,
      async execute(_toolCallId, params, signal) {
        const exit = await invocation.runExit(service.read(params.key), { signal });
        if (Exit.isSuccess(exit)) return { content: [{ type: 'text', text: exit.value }], details: undefined };
        signal?.throwIfAborted();
        throw new Error('The tool failed.');
      },
    } satisfies PoHeadlessTool<typeof Params>;
  }),
);
```

Here `service.read` returns an Effect of a string.

## Design-time decoupling

Never import `@agimon-ai/po-codemode` in `src/**` of a package that owns tools or namespaces, and never add it as a runtime dependency (keep it in `devDependencies` only for `assertCodemodeContract` tests). The contracts live in `@agimon-ai/po-core` as pure types and DI tags (never value-import them in direct tool modules):

- `PO_CODEMODE_CONTRACT`, `PO_CODEMODE_FILES_CONTRACT` and the namespace types from `@agimon-ai/po-core/codemode` for following or registering namespaces
- `PO_SHELL_VARIABLES_CONTRACT` and `PO_SUPERVISED_SHELL_CONTRACT` from `@agimon-ai/po-core/shell`
- `codemodeToolContext(context)` from `@agimon-ai/po-core/toolOutput` for stamping a tool execution context when a namespace delegates to `tool.execute`

This keeps direct tools runnable on hosts without code mode installed and avoids circular or unnecessary runtime dependencies.

## Two-part runtime output convention

Output trimming is owned in one place so direct model calls stay bounded while code-mode scripts receive full structured data within safety limits.

### 1. Direct tools check `forModel(context)` and trim once

Import from `@agimon-ai/po-core/toolOutput`:

- `forModel(context)`: returns `context?.invocation?.surface !== 'codemode'`. True for direct model calls; false only when the host stamped `context.invocation = { surface: 'codemode' }`.
- `boundToolText(options)`: async helper that trims text to character, byte, and line budgets and optionally spills full output to session storage.
- `trimToolText(options)`: synchronous variant with the same result shape: `{ text, truncated, originalChars, originalBytes, originalLines, omittedChars, omittedBytes, omittedLines }`. Omissions use the standard marker `[... N lines (B bytes) omitted ...]`.
- `utf8Length(text)`: allocation-free UTF-8 byte length helper.

```ts
import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { boundToolText, forModel } from '@agimon-ai/po-core/toolOutput';

export default defineServerTool({
  description: 'Inspect records.',
  parameters: Params,
  async execute(_toolCallId, params, signal, _onUpdate, context) {
    if (signal?.aborted) return { content: [{ type: 'text', text: 'Aborted' }], isError: true };
    const raw = await loadRecords(params, signal);
    if (!forModel(context)) {
      return { content: [{ type: 'text', text: raw }], details: { truncated: false } };
    }
    const bounded = await boundToolText({ text: raw, maxChars: 16_000 });
    return {
      content: [{ type: 'text', text: bounded.text }],
      details: { truncated: bounded.truncated },
    };
  },
});
```

Important boundary: `context.invocation` controls output trimming only. Never use `context.invocation` or `forModel(context)` for authorization, approval bypass, trust checks, or caller identity.

### 2. Code-mode namespaces delegate cleanly and never call `forModel`

A namespace member either:

- calls the direct tool's `execute` with `codemodeToolContext(context)` from `@agimon-ai/po-core/toolOutput`, or
- calls the shared underlying service directly with `{ trimForModel: false }`.

Namespaces never call `forModel`. `exec` trims the combined script result once at the code-mode boundary.

## Keep safety caps separate from model trimming

Hard operational limits that protect host memory, disk, IPC, or subprocesses apply on every call, including code mode. Keep them separate from model-facing output budgets:

- Name constants `*_SAFETY_*` (for example `MAX_RESPONSE_SAFETY_BYTES`), or
- Annotate inline caps with `// safety-cap: <reason>`.

Never gate a safety cap behind `forModel(context)`, and never name a model-facing truncation budget as a safety cap.

## Verify with `assertToolContract`

Every direct tool must have a contract test using `assertToolContract` from `@agimon-ai/po-core/testing`:

```ts
import { assertToolContract } from '@agimon-ai/po-core/testing';

await assertToolContract(tool, {
  context: directContext, // invocation must be absent
  oversized: {
    args: oversizedArgs,
    modelBudgetChars: 16_000,
    safetyCapChars: 2 * 1024 * 1024, // optional; defaults to TOOL_CONTRACT_SAFETY_CHARS (2 MiB)
    fullMarker: 'END_OF_PAYLOAD', // optional substring expected in code-mode output
  },
});
```

For tools whose output is small by construction, pass `boundedOutput` (reason string) and `args` instead of `oversized`. Pass `abortExempt` only when a tool has a documented reason not to honor abort signals.

`assertToolContract(tool, fixtures)` verifies six invariants:

1. **Closed schema**: `parameters` is an object schema with `additionalProperties: false`.
2. **Abort**: an already-aborted `AbortSignal` rejects or returns `isError: true`.
3. **Direct trimming**: a direct call (without `context.invocation`) trims oversized output within `modelBudgetChars` and includes an omission marker or truncation detail.
4. **Code-mode full output**: a call with `codemodeToolContext(context)` skips model trimming and returns full output within `safetyCapChars`.
5. **No argument spoofing**: passing `invocation: { surface: 'codemode' }` in tool `args` is rejected by the schema and still trims as a direct call.
6. **No `toolCallId` spoofing**: passing `toolCallId: 'codemode'` without `context.invocation` still trims as a direct call.
