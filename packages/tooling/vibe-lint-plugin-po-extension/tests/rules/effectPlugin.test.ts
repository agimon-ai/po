import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { effectPluginBoundary, effectRootContracts } from '../../src/rules/effectPlugin.js';

const SESSION_TAG = `import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
export const NotesService = defineServiceContract<{ read(): string }>()('po/notes', {
  scope: 'session',
  description: 'Keep notes',
});
`;

describe('effect-plugin-boundary', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-effect-plugin-'));
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-demo', poServer: { entry: './generated/server.ts' } }));
    write('src/schemas/notesService.ts', SESSION_TAG);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, source: string): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return filePath;
  }

  function check(filePath: string): string | null {
    return effectPluginBoundary.check?.(filePath, root) ?? null;
  }

  it.each([
    'Effect.forkDetach(work)',
    'work.pipe(Effect.forkDetach)',
    "import { Effect as E } from 'effect'; E.forkDetach(work)",
    "import * as E from 'effect/Effect'; E.forkDetach(work)",
    "import { forkDetach as start } from 'effect/Effect'; start(work)",
  ])('rejects work that survives root retirement: %s', (source) => {
    expect(check(write('src/services/demo/index.ts', source))).toContain('Effect.forkScoped');
  });

  it('permits scoped work and unrelated methods', () => {
    expect(check(write('src/services/demo/index.ts', 'Effect.forkScoped(work); other.forkDetach(work)'))).toBeNull();
  });
  it.each(['publish', '() => publish()', '() => { running = undefined; void publish(); }'])(
    'rejects recursive publication in finally: %s',
    (callback) => {
      const code = `const publish = () => send().finally(${callback});`;
      expect(check(write('src/services/demo/index.ts', code))).toContain('recursive Promise.finally');
    },
  );

  it('requires a synchronous reset when admission can skip the publication program', () => {
    const source = (reset: string) => `function publishView() {
      if (publishing) { publishAgain = true; return; }
      ${reset}
      const program = Effect.gen(function* () { yield* delay; publishAgain = false; });
      publishing = admission().then(() => run(program)).finally(() => {
        publishing = undefined;
        if (publishAgain) publishView();
      });
    }`;
    const file = 'src/services/demo/index.ts';
    expect(check(write(file, source('')))).toContain('clear publishAgain before admission');
    expect(check(write(file, source('publishAgain = false;')))).toBeNull();
  });

  it.each(['if (queue.length) drain();', 'if (!pending) return; drain();', 'notify();', 'drain(n - 1);'])(
    'allows bounded drains and unrelated cleanup: %s',
    (body) => {
      const code = `function drain(n) { return send().finally(() => { ${body} }); }`;
      expect(check(write('src/services/demo/index.ts', code))).toBeNull();
    },
  );

  it('rejects bare host capabilities but not erased types', () => {
    const file = write(
      'src/services/demo/index.ts',
      `import 'os'; import 'fs/promises'; import {type Stats} from 'fs';`,
    );
    expect(check(file)).toContain('os import');
    expect(check(file)).toContain('fs/promises import');
    expect(check(file)).not.toContain('fs import');
  });

  it('limits scoped permits and single-flight to service adapters', () => {
    const code = `async function load(signal) {
      const cache = Effect.runSync(Cache.make({capacity: 1, timeToLive: 0, lookup: scan}));
      await Effect.runPromise(Cache.get(cache, key), {signal});
      await Effect.runPromise(Scope.provide(lock.takeScoped(1), scope), {signal});
      Effect.runSync(Scope.close(scope, Exit.void));
    }`;
    expect(check(write('src/services/data/index.ts', code))).toBeNull();
    expect(check(write('src/extensions/root.server.ts', code))).toContain('Effect.runPromise');
  });

  it.each([
    'Effect.runSync(Cache.make({capacity: 1, timeToLive: 100}))',
    'Effect.runPromise(Cache.get(cache, key), {signal})',
    'await Effect.runPromise(Cache.get(cache, key))',
    'await Effect.runPromise(Scope.provide(work, scope), {signal})',
    'Effect.runFork(Cache.get(cache, key))',
  ])('rejects %s', (call) => {
    expect(check(write('src/services/data/index.ts', `async function load(signal) { ${call} }`))).toContain(
      'Effect.run',
    );
  });
  it('bans plugin-owned runtimes, Symbol.for globals, and node host modules', () => {
    const file = write(
      'src/services/notes/index.ts',
      `import { Effect, ManagedRuntime } from 'effect';
import * as fs from 'node:fs';
import * as path from 'node:path';
const registry = Symbol.for('po.notes');
export const run = () => Effect.runPromise(Effect.succeed(path.join('a', String(registry), String(fs))));
export const runtime = ManagedRuntime;
`,
    );
    const message = check(file);
    expect(message).toContain('ManagedRuntime import');
    expect(message).toContain('Effect.runPromise');
    expect(message).toContain('Symbol.for global');
    expect(message).toContain('node:fs import');
    expect(message).not.toContain('node:path');
  });

  it.each([
    "import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'; new NodeTracerProvider();",
    "import { OtlpTracer as Exporter } from 'effect/observability'; Exporter.layer({});",
    "export { NodeSdk } from '@effect/opentelemetry/NodeSdk';",
    "const load = () => import('@opentelemetry/exporter-trace-otlp-http');",
    "const sdk = require('@opentelemetry/sdk-logs');",
    "const load = () => import('@agimon-ai/po-logsink/telemetry/node');",
  ])('rejects plugin-owned telemetry implementations: %s', (source) => {
    expect(check(write('src/services/notes/sync.ts', source))).toContain('use host-owned observability');
  });

  it('allows borrowing telemetry and type-only SDK references', () => {
    const file = write(
      'src/services/notes/index.ts',
      `
import { type SpanExporter } from '@opentelemetry/sdk-trace-node';
import { Effect, Metric } from 'effect';
export type { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
export const count = Metric.counter('notes.read');
export const read = Effect.succeed('note').pipe(Effect.withSpan('notes.read'));
`,
    );
    expect(check(file)).toBeNull();
  });

  it('checks edge-reachable sync modules and honors .edge.tsx replacements', () => {
    const shim = write('src/services/notes/sync.ts', "import 'node:fs';");
    write('src/main.edge.tsx', "import './services/notes/sync.js';");
    expect(check(shim)).toContain('node:fs import');
    write('src/services/notes/sync.edge.tsx', 'export {};');
    expect(check(shim)).toBeNull();
    expect(check(write('src/other.tsx', "import 'node:fs';"))).toContain('node:fs import');
  });

  it('allows node host modules in a named sync.ts module and type-only imports', () => {
    const sync = write(
      'src/services/notes/sync.ts',
      `import * as fs from 'node:fs';\nexport const read = fs.readFileSync;\n`,
    );
    const typed = write(
      'src/services/notes/index.ts',
      `import type { Stats } from 'node:fs';\nexport type S = Stats;\n`,
    );
    expect(check(sync)).toBeNull();
    expect(check(typed)).toBeNull();

    const hostNode = write(
      'src/services/host/index.ts',
      `import * as fs from 'node:fs';\nexport const read = fs.readFileSync;\n`,
    );
    expect(check(hostNode)).toContain('node:fs import');
    write('src/services/host/index.edge.ts', `export const read = () => '';\n`);
    expect(check(hostNode)).toBeNull();
  });

  it('rejects retired service tags and checks Brain descriptions even for named service ids', () => {
    const file = 'src/schemas/tag.ts';
    expect(
      check(
        write(
          file,
          "import { defineServiceTag as tag } from '@agimon-ai/po-core/pluginAbi'; export const Notes = tag<object>()({ id: 'po/notes', scope: 'session', description: 'Read notes.' });",
        ),
      ),
    ).toContain('replace defineServiceTag with defineServiceContract');
    expect(
      check(
        write(file, SESSION_TAG.replace("'po/notes'", 'NOTES_ID').replace(/description: .*,/u, "description: '   ',")),
      ),
    ).toContain('without a literal description');
    expect(check(write(file, SESSION_TAG.replace("'po/notes'", 'NOTES_ID')))).toBeNull();
  });

  it('requires a literal description and scope on every service contract', () => {
    const file = write(
      'src/schemas/badService.ts',
      `import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
export const Bad = defineServiceContract<object>('po/bad', { scope: 'global', description: '' });
`,
    );
    const message = check(file);
    expect(message).toContain('without a literal description');
    expect(message).toContain('without a literal host, workspace, or session scope');
    const legacy = write(
      'src/schemas/legacyService.ts',
      `import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
export const Legacy = defineServiceContract<object>()('po/legacy', { scope: 'session' });
`,
    );
    expect(check(legacy)).toContain('without a literal description');
    const direct = write(
      'src/schemas/directService.ts',
      `import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
export const Direct = defineServiceContract<object>('po/direct', { scope: 'host' });
`,
    );
    expect(check(direct)).toContain('without a literal description');
    expect(check(path.join(root, 'src/schemas/notesService.ts'))).toBeNull();
  });

  it('rejects a contract or root that provides a tag outside its scope folder', () => {
    const hostContract = write(
      'src/extensions/(backend)/contract/notes.server.ts',
      `import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { NotesService } from '../../../schemas/notesService';
export default defineServiceContract(NotesService);
`,
    );
    const sessionRoot = write(
      'src/extensions/workspaces/sessions/(backend)/root.server.ts',
      `import { Effect } from 'effect';
import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { NotesService } from '../../../../schemas/notesService';
export default defineRoot(Effect.succeed({}), { services: [defineService(NotesService, Effect.succeed({ read: () => '' }))] });
`,
    );
    expect(check(hostContract)).toContain('NotesService has scope session but is provided at the host folder');
    expect(check(sessionRoot)).toBeNull();
  });

  it('applies to routed packages without a poServer block and ignores non-plugin packages and tests', () => {
    const file = write('src/services/notes/index.ts', `const key = Symbol.for('po.notes');\nexport { key };\n`);
    const test = write('src/services/notes/index.test.ts', `const key = Symbol.for('po.notes');\nexport { key };\n`);
    expect(check(test)).toBeNull();
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-demo' }));
    expect(check(file)).toBeNull();
    write('src/extensions/(backend)/tool/hello.server.ts', 'export default {};');
    expect(check(file)).toContain('Symbol.for global');
  });
});

describe('effect-root-contracts', () => {
  let root: string;
  const ROOT = 'src/extensions/workspaces/sessions/(backend)/root.server.ts';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-effect-root-'));
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-demo' }));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, source: string): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return filePath;
  }

  function check(filePath: string): string | null {
    return effectRootContracts.check?.(filePath, root) ?? null;
  }

  const imports = `import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { NOTES_CONTRACT } from '../../../../schemas/notes';
import { loadNotes } from '../../../../services/notes';
`;

  it('requires a literal swap policy and rejects discarded imperative providers', () => {
    const root = (options: string, body = '') =>
      check(
        write(ROOT, imports + 'export default defineRoot(Effect.gen(function* () {' + body + '}), {' + options + '});'),
      );
    expect(root('')).toContain('exclusive');
    expect(root('exclusive: setting')).toContain('exclusive');
    expect(root('exclusive: true', 'scope.provide(KEY, value);')).toContain('defineService');
    expect(root('exclusive: true')).toBeNull();
  });
  it('grants platform services implicitly, including aliases', () => {
    const file = write(
      ROOT,
      `${imports}
import { Path } from 'effect';
import { Path as PathService } from 'effect/Path';
import { Digest } from 'effect/crypto';
export default defineRoot(Effect.gen(function* () {
  yield* Path.Path;
  yield* PathService;
  yield* Digest.Digest;
}), { id: 'demo/session', exclusive: false, inject: [], services: [] });`,
    );
    expect(check(file)).toBeNull();
  });

  it('accepts a root that injects what it yields and binds a declared contract', () => {
    write(
      'src/extensions/workspaces/sessions/(backend)/contract/notes.server.ts',
      `import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { NOTES_CONTRACT } from '../../../../../schemas/notes';
export default defineServiceContract(NOTES_CONTRACT);
`,
    );
    const file = write(
      ROOT,
      `${imports}
export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const notes = yield* loadNotes;
    yield* Effect.addFinalizer(() => Effect.void);
    return { agent, scope, notes };
  }),
  { id: 'demo/session', exclusive: false, inject: [PoHeadlessHost, PO_SERVER_SCOPE_CONTRACT], services: [defineService(NOTES_CONTRACT, Effect.succeed({}))] },
);
`,
    );
    expect(check(file)).toBeNull();
  });

  it('implicitly grants PoInvocation from the ABI, but not an unrelated service with the same name', () => {
    const source = (specifier: string) => `${imports}
import { PoInvocation as Invocation } from '${specifier}';
export default defineRoot(Effect.gen(function* () { return yield* Invocation; }), { id: 'demo/session', exclusive: false });
`;
    expect(check(write(ROOT, source('@agimon-ai/po-core/pluginAbi')))).toBeNull();
    expect(check(write(ROOT, source('./unrelated')))).toContain('Invocation is yielded but not declared');
  });

  it('resolves a root default-exported through a local const', () => {
    const file = write(
      ROOT,
      `${imports}
const sessionRoot = defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    return { agent };
  }),
  { id: 'demo/session', exclusive: false },
);
export default sessionRoot;
`,
    );
    expect(check(file)).toContain('PoHeadlessHost is yielded but not declared');
  });

  it('reports a yielded service missing from inject and a bound contract with no contract file', () => {
    const file = write(
      ROOT,
      `${imports}
export default defineRoot(
  Effect.gen(function* () {
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const notes = yield* NOTES_CONTRACT;
    return { agent, scope, notes };
  }),
  { id: 'demo/session', exclusive: false, inject: [PoHeadlessHost], services: [defineService(NOTES_CONTRACT, Effect.succeed({}))] },
);
`,
    );
    const message = check(file);
    expect(message).toContain('NOTES_CONTRACT is yielded but not declared in defineRoot({ inject })');
    expect(message).toContain('NOTES_CONTRACT is bound but no contract/*.server.ts declares');
    expect(message).not.toContain('PoHeadlessHost');
    // The level's own scope and host are granted implicitly.
    expect(message).not.toContain('PO_SERVER_SCOPE_CONTRACT');
  });

  it('requires the default export to be defineRoot from the plugin ABI and ignores other files', () => {
    const retired = write(
      ROOT,
      `import { defineRoot } from '@agimon-ai/po-core/extensionFile';
export default defineRoot({});
`,
    );
    expect(check(retired)).toContain(
      'defineRoot(Effect, { id, inject, services }) imported from @agimon-ai/po-core/pluginAbi',
    );
    const tool = write('src/extensions/(backend)/tool/hello.server.ts', 'export default {};');
    expect(check(tool)).toBeNull();
  });

  it('rejects lazy execution acquisition during mount and allows it in deferred activities', () => {
    const bad = write(
      ROOT,
      `${imports}
export default defineRoot(
  Effect.gen(function* () {
    yield* acquireExecution(NOTES_CONTRACT);
    return {};
  }),
  { id: 'demo/session', exclusive: false, inject: [] },
);
`,
    );
    expect(check(bad)).toContain('do not acquire lazy execution resources');
    const good = write(
      ROOT,
      `${imports}
export default defineRoot(
  Effect.gen(function* () {
    yield* Effect.forkScoped(awaitDispatchReady());
    return {};
  }),
  { id: 'demo/session', exclusive: false, inject: [] },
);
`,
    );
    expect(check(good)).toBeNull();
  });

  it('rejects unstable Effect primitives and cold-read lazy execution inside plugin source', () => {
    write('package.json', JSON.stringify({ name: '@agimon-ai/po-demo', poServer: { entry: './generated/server.ts' } }));
    const service = write(
      'src/services/demo/index.ts',
      `import { LayerMap } from 'effect';
import { LayerRef } from 'effect/LayerRef';
export const bad = [LayerMap, LayerRef];
`,
    );
    expect(effectPluginBoundary.check!(service, root)).toContain('unstable Effect primitive LayerMap');
    expect(effectPluginBoundary.check!(service, root)).toContain('unstable Effect primitive LayerRef');
    const coldLoader = write(
      'src/services/demo/lazy.ts',
      `export const svc = defineLazyService(NOTES_CONTRACT, {
  loader: () => acquireExecution(NOTES_CONTRACT),
});
`,
    );
    expect(effectPluginBoundary.check!(coldLoader, root)).toContain('do not acquire lazy execution resources');
    const meta = write(
      'src/services/demo/meta.ts',
      `export function inspectCapabilities() {
  return acquireReadyLease();
}
`,
    );
    expect(effectPluginBoundary.check!(meta, root)).toContain('do not acquire lazy execution resources');
    const stable = write(
      'src/services/demo/stable.ts',
      `import { Effect, TxRef, TxHashMap, Semaphore, RcRef, RcMap, Layer } from 'effect';
export const ok = { Effect, TxRef, TxHashMap, Semaphore, RcRef, RcMap, Layer };
`,
    );
    expect(effectPluginBoundary.check!(stable, root)).toBeNull();
  });
});
