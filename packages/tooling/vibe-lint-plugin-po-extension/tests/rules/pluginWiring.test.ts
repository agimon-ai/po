import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

import { hasPluginHelperCall, hookMetadata, pluginCompositionWiring } from '../../src/rules/pluginWiring.js';

const roots: string[] = [];
function check(relative: string, source: string, packageName?: string, rule = pluginCompositionWiring) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-wiring-'));
  roots.push(root);
  if (packageName) fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: packageName }));
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return rule.check?.(file, root);
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('hook metadata', () => {
  const route = 'src/extensions/workspaces/sessions/(backend)/hook/agent-settled.server.ts';
  const metadata = `name: 'sync-reminders', description: 'Publish due reminders.'`;
  const checkHook = (source: string, file = route) => check(file, source, undefined, hookMetadata);

  it('checks authored properties rather than doc comments or defaults overwritten by spreads', () => {
    expect(checkHook(`/** ${metadata} */ export default defineHook({ handle() {} });`)).toContain('literal');
    expect(
      checkHook(`const hookName = 'sync-reminders'; export default defineHook({ ${metadata}, name: hookName });`),
    ).toContain('name as a string literal');
    expect(checkHook(`export default defineHook({ ${metadata}, ...root.hook });`)).toContain('after any spread');
    expect(checkHook(`export default defineHook({ ...root.hook, ${metadata} });`)).toBeNull();
    expect(checkHook(`export default defineHook({ ${metadata}, description: '  ' });`)).toContain('nonblank');
    expect(checkHook(`export default defineHook({ ${metadata}, name: 'sync Reminders' });`)).toContain('kebab');
    expect(checkHook(`export default defineHook({ ${metadata}, description: '${'a'.repeat(241)}' });`)).toContain(
      '240',
    );
  });

  it('requires the helper on optional routes and validates every branch that returns a hook', () => {
    const optional = (factory: string) =>
      `export default defineRoutedContribution(${factory}, { cardinality: 'optional' });`;
    expect(checkHook(optional(`() => ({ ${metadata} })`))).toContain('through defineHook');
    expect(checkHook(optional(`defineHook(() => enabled ? { ${metadata} } : undefined)`))).toBeNull();
    expect(
      checkHook(optional(`defineHook(() => { if (disabled) return undefined; return { name: 'sync-reminders' }; })`)),
    ).toContain('description');
  });

  it('checks an Effect-built hook through its callback', () => {
    expect(
      checkHook(`export default defineHook(Effect.map(root.tag, (r) => ({ ...r.hook, ${metadata} })));`),
    ).toBeNull();
    expect(
      checkHook(`export default defineHook(Effect.map(root.tag, (r) => ({ ${metadata}, ...r.hook })));`),
    ).toContain('after any spread');
    expect(checkHook(`export default defineHook(Effect.map(root.tag, (r) => r.hook));`)).toContain('directly');
  });
  it('checks imperative object registrations for the same metadata, without the routed helper', () => {
    const service = 'src/services/demo/index.ts';
    expect(checkHook(`agent.registerHook({ ${metadata} });`, service)).toBeNull();
    expect(checkHook(`agent.registerHook({ ${metadata} } satisfies PoHeadlessHook);`, service)).toBeNull();
    expect(checkHook(`agent.registerHook({ name: 'sync-reminders', event: 'agent_end' });`, service)).toContain(
      'description',
    );
    expect(checkHook(`const hooks = [defineHook({ name: 'sync-reminders' })];`, service)).toContain('description');
  });
  it('enforces aliased, wrapped, and non-shadowed defineHook declarations on routed files', () => {
    expect(
      checkHook(
        `import { defineHook as hook, defineRoutedContribution as routed } from '@agimon-ai/po-core/pluginAbi';
        export default routed(hook({ ${metadata} }), { cardinality: 'optional' });`,
      ),
    ).toBeNull();
    expect(checkHook(`export default (defineHook({ ${metadata} }));`)).toBeNull();
    expect(checkHook(`export default defineHook({ ${metadata} }) satisfies unknown;`)).toBeNull();
    expect(
      checkHook(`function defineHook(x: unknown) { return x; } export default defineHook({ ${metadata} });`),
    ).toContain('shadowing');
    expect(
      checkHook(
        `const defineRoutedContribution = (x: unknown) => x; export default defineRoutedContribution(defineHook({ ${metadata} }));`,
      ),
    ).toContain('shadowing');
  });
  it('rejects imperative registerHook calls inside routed backend hook files', () => {
    expect(checkHook(`export default defineHook({ ${metadata} }); host.registerHook(extra);`)).toContain(
      'declaratively',
    );
    expect(checkHook(`export default defineHook({ ${metadata} }); host.registerHook({ ${metadata} });`)).toContain(
      'declaratively',
    );
  });
  it('validates Effect.succeed hooks and explicit event literals', () => {
    expect(
      checkHook(`export default defineHook(Effect.succeed({ ${metadata}, event: 'agent_settled' as const }));`),
    ).toBeNull();
    expect(checkHook(`export default defineHook(Effect.succeed({ name: 'sync-reminders' }));`)).toContain(
      'description',
    );
    expect(checkHook(`const ev = 'agent_settled'; export default defineHook({ ${metadata}, event: ev });`)).toContain(
      'hook event',
    );
    expect(checkHook(`export default defineHook({ ${metadata}, event: '  ' });`)).toContain('hook event');
  });
  it('validates stage literals and accepts omitted or typed stage metadata', () => {
    for (const stage of ['guard', 'prepare', 'normal', 'settle', 'finalize']) {
      expect(checkHook(`export default defineHook({ ${metadata}, stage: '${stage}' as const });`)).toBeNull();
    }
    expect(checkHook(`export default defineHook({ ${metadata}, stage: undefined });`)).toBeNull();
    expect(checkHook(`export default defineHook({ ${metadata}, stage: 'early' });`)).toContain('guard');
    expect(checkHook(`const stage = 'guard'; export default defineHook({ ${metadata}, stage });`)).toContain('stage');
  });
  it('validates before and after literal arrays without requiring targets to exist locally', () => {
    expect(
      checkHook(
        `export default defineHook({ ${metadata}, before: ['missing-hook'] as const, after: ['other-hook'] });`,
      ),
    ).toBeNull();
    expect(checkHook(`export default defineHook({ ${metadata}, before: ['bad_name'] });`)).toContain('kebab');
    expect(checkHook(`export default defineHook({ ${metadata}, after: ['${'a'.repeat(65)}'] });`)).toContain('64');
    expect(checkHook(`export default defineHook({ ${metadata}, before: ['dup', 'dup'] });`)).toContain('duplicate');
    expect(checkHook(`export default defineHook({ ${metadata}, after: ['sync-reminders'] });`)).toContain('itself');
    expect(checkHook(`export default defineHook({ ${metadata}, before: ['shared'], after: ['shared'] });`)).toContain(
      'both before and after',
    );
    expect(checkHook(`const list = ['a']; export default defineHook({ ${metadata}, before: list });`)).toContain(
      'array',
    );
    expect(checkHook(`export default defineHook({ ${metadata}, after: [...other] });`)).toContain('literal');
  });
  it('restricts failure: block to operation_before without bestEffort and respects explicit event override', () => {
    const opBefore = 'src/extensions/workspaces/sessions/(backend)/hook/operation-before.server.ts';
    expect(checkHook(`export default defineHook({ ${metadata}, failure: 'block' });`, opBefore)).toBeNull();
    expect(
      checkHook(`export default defineHook({ ${metadata}, event: 'operation_before', failure: 'block' });`, route),
    ).toBeNull();
    expect(checkHook(`export default defineHook({ ${metadata}, failure: 'block' });`, route)).toContain(
      'operation_before',
    );
    expect(
      checkHook(`export default defineHook({ ${metadata}, event: 'operation_after', failure: 'block' });`, opBefore),
    ).toContain('operation_after');
    expect(
      checkHook(`export default defineHook({ ${metadata}, failure: 'block', bestEffort: true });`, opBefore),
    ).toContain('bestEffort');
    expect(
      checkHook(
        `agent.registerHook({ ${metadata}, event: 'tool_call', failure: 'block' });`,
        'src/services/demo/index.ts',
      ),
    ).toContain('operation_before');
  });
  it('rejects concurrent: true on serial events and preserves spreads and optional factories', () => {
    const sessionStart = 'src/extensions/workspaces/sessions/(backend)/hook/sessionStart.server.ts';
    const opAfter = 'src/extensions/workspaces/sessions/(backend)/hook/operation-after.server.ts';
    expect(checkHook(`export default defineHook({ ${metadata}, concurrent: true });`, route)).toBeNull();
    expect(checkHook(`export default defineHook({ ${metadata}, concurrent: true });`, sessionStart)).toContain(
      'session_start',
    );
    expect(checkHook(`export default defineHook({ ${metadata}, concurrent: true });`, opAfter)).toContain(
      'operation_after',
    );
    expect(
      checkHook(`export default defineHook({ ${metadata}, event: 'tool_call', concurrent: true });`, route),
    ).toContain('tool_call');
    expect(
      checkHook(
        `export default defineHook({ ...root.hook, ${metadata}, stage: 'settle', after: ['a'] });`,
        sessionStart,
      ),
    ).toBeNull();
    expect(checkHook(`export default defineHook({ ...root.hook, ${metadata}, failure: 'block' });`, route)).toBeNull();
    expect(
      checkHook(
        `export default defineRoutedContribution(defineHook(() => enabled ? { ...root.hook, ${metadata}, stage: 'guard', before: ['next'] } : undefined), { cardinality: 'optional' });`,
        route,
      ),
    ).toBeNull();
  });
});
describe('plugin composition wiring', () => {
  it('discovers typed factories through AST, excluding misleading text', () => {
    const parse = (text: string) => ts.createSourceFile('entry.ts', text, ts.ScriptTarget.Latest, true);
    expect(hasPluginHelperCall(parse('defineServerPlugin<Options>(name, factory)'), 'defineServerPlugin')).toBe(true);
    expect(
      hasPluginHelperCall(parse(`const text = 'defineServerPlugin('; // defineServerPlugin()`), 'defineServerPlugin'),
    ).toBe(false);
    expect(
      hasPluginHelperCall(
        parse(`import {defineServerPlugin as plugin} from 'contracts'; plugin<Options>(name, factory);`),
        'defineServerPlugin',
      ),
    ).toBe(true);
  });
  it('accepts declared roots and gated contributions', () => {
    expect(
      check(
        'generated/server.ts',
        `export const serverPlugin = defineEffectServerPlugin({name: 'demo', session: {
      roots: [gateRoot<never, 'session'>()(rootSession)],
      contributions: { hooks: [gateAt<G>()(withIdentity({ event: 'agent_start' }, asContribution(hook)))] },
    }});`,
      ),
    ).toBeNull();
  });
  it('recognizes aliased helpers', () => {
    expect(
      check(
        'src/extensions/server.ts',
        `import {defineEffectServerPlugin as define} from '@agimon-ai/po-core/pluginAbi';
      export default define({name:'demo', session:{roots:[]}});`,
      ),
    ).toBeNull();
  });
  it('rejects vanilla wiring even without a helper call', () => {
    expect(
      check('src/extensions/server.ts', 'export default function activate(pi) { pi.registerTool(tool); }'),
    ).toContain('Use defineEffectServerPlugin');
  });
  it('rejects imperative registration, scope access and the retired connector', () => {
    expect(
      check(
        'src/extensions/server.ts',
        `import {connectPoExtensionRunnerHost as connect} from 'host';
      defineEffectServerPlugin({name:'demo', session: {roots: []}}); renamedHost.registerApi(api); scope.resolve(X); connect(pi);`,
      ),
    ).toContain('renamedHost.registerApi, scope.resolve, connectPoExtensionRunnerHost');
  });
  it('rejects legacy lifecycle names, level factories and imperative contributions', () => {
    for (const entry of ['src/extensions/server.ts', 'src/adapters/server/facet.ts']) {
      expect(check(entry, `defineEffectServerPlugin({name:'demo', onStart() {}, session: () => ({})});`)).toContain(
        'legacy lifecycle onStart, imperative session level factory',
      );
    }
    expect(
      check(
        'src/extensions/server.ts',
        `defineEffectServerPlugin({name:'demo', session: {contributions: {tools: () => [] }}});`,
      ),
    ).toContain('imperative tools registration');
  });
  it('rejects imperative registration bypasses in routed declarative surface files', () => {
    expect(
      check('src/extensions/workspaces/sessions/(backend)/api/route.server.ts', 'host.registerApi(api);'),
    ).toContain('export default defineRoute');
    expect(check('src/extensions/(backend)/channel/updates.server.ts', 'host.registerChannel(channel);')).toContain(
      'export default defineChannel',
    );
    expect(check('src/extensions/(backend)/method/read.server.ts', 'host.registerMethod(method);')).toContain(
      'export default defineMethod',
    );
    expect(check('src/extensions/(backend)/hook/agent-start.server.ts', 'agent.registerHook(hook);')).toContain(
      'export default defineHook',
    );
    expect(
      check(
        'src/extensions/workspaces/sessions/(backend)/api/route.server.ts',
        'export default defineRoute(route); // host.registerApi(api)',
      ),
    ).toBeNull();
    expect(check('src/extensions/(backend)/_lib/hostOffer.ts', 'if (mountApi) host.registerApi(api);')).toBeNull();
  });
  it('ignores core implementation and deleted paths', () => {
    expect(check('src/controllers/serverPlugin.ts', 'host.registerApi(api); context.get(SERVICE);')).toBeNull();
    expect(pluginCompositionWiring.check?.('/missing/src/extensions/server.ts', '/missing')).toBeNull();
  });
});
