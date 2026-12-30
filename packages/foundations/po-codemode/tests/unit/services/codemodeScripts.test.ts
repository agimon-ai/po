import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoIsolateService } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { describeScript, FileSystemCodemodeScriptsService } from '../../../src/services/codemodeScripts';
import { createCodemodeTools } from '../../../src/services/codemodeTools';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-codemode-scripts-')));
  roots.push(root);
  const temporaryDirectory = path.join(root, 'tmp');
  const plugin = path.join(root, 'plugins/web/codemode');
  fs.mkdirSync(plugin, { recursive: true });
  fs.writeFileSync(path.join(plugin, 'titles.ts'), '/**\n * Reads page titles.\n *\n * Details.\n */\nreturn 1;');
  const otherPlugin = path.join(root, 'plugins/ops/codemode');
  fs.mkdirSync(otherPlugin, { recursive: true });
  fs.writeFileSync(path.join(otherPlugin, 'deploy.ts'), 'return 2;');
  const registry = createCodemodeRegistry();
  const registration = registry.registerScripts('test', { domain: 'web', directory: plugin });
  registry.registerScripts('test', { domain: 'ops', directory: otherPlugin });
  const env = createNodePlatform().env(root);
  const scripts = new FileSystemCodemodeScriptsService({
    registry,
    run: Effect.runPromise,
    fs: () => env,
    temporaryDirectory: () => temporaryDirectory,
  });
  return { env, plugin, registry, registration, scripts, session: path.join(temporaryDirectory, 'codemode') };
}

describe('describeScript', () => {
  it('takes the first paragraph of the leading doc comment, or the first line of code', () => {
    expect(describeScript('/**\n * Reads page\n * titles.\n *\n * More.\n */\nreturn 1;')).toBe('Reads page titles.');
    expect(describeScript('\n\nconst a = 1;\nreturn a;')).toBe('const a = 1;');
    expect(describeScript(`/** ${'x'.repeat(300)} */`)).toHaveLength(160);
  });
});

describe('FileSystemCodemodeScriptsService', () => {
  it('serializes concurrent saves and respects existing files', async () => {
    const { scripts, session } = setup();
    fs.mkdirSync(session, { recursive: true });
    fs.writeFileSync(`${session}/exec-9.ts`, 'existing');
    const saved = await Promise.all(Array.from({ length: 12 }, (_, i) => scripts.save(String(i))));
    expect(new Set(saved.map((entry) => entry?.path)).size).toBe(12);
    saved.forEach((entry, i) => expect(fs.readFileSync(entry!.path, 'utf8')).toBe(String(i)));
    expect(fs.readFileSync(`${session}/exec-9.ts`, 'utf8')).toBe('existing');
  });

  it('scans once for warm saves and resynchronizes after a competing write', async () => {
    const { scripts, env, session } = setup();
    const scans = vi.spyOn(env, 'listDir');
    for (let i = 1; i <= 100; i++) expect((await scripts.save(String(i)))?.specifier).toBe(`session:exec-${i}`);
    expect(scans).toHaveBeenCalledTimes(1);
    fs.writeFileSync(`${session}/exec-101.ts`, 'other');
    fs.writeFileSync(`${session}/exec-150.ts`, 'later');
    expect((await scripts.save('new'))?.specifier).toBe('session:exec-151');
    expect(fs.readFileSync(`${session}/exec-101.ts`, 'utf8')).toBe('other');
    expect(scans).toHaveBeenCalledTimes(2);
  });

  it('bounds live reads and keeps numeric order up to the listing cap', async () => {
    const { scripts, plugin, env } = setup();
    for (let i = 1; i <= 201; i++) fs.writeFileSync(`${plugin}/${i}.ts`, String(i));
    const read = env.readTextFile.bind(env);
    let active = 0;
    let peak = 0;
    vi.spyOn(env, 'readTextFile').mockImplementation(async (...args) => {
      peak = Math.max(peak, ++active);
      const result = await read(...args);
      active--;
      return result;
    });
    const entries = await scripts.list(['web'], 300);
    expect(peak).toBe(8);
    expect(entries.map((entry) => entry.description)).toEqual(Array.from({ length: 200 }, (_, i) => String(i + 1)));
    fs.writeFileSync(`${plugin}/1.ts`, 'changed');
    expect((await scripts.list(['web'], 1))[0]?.description).toBe('changed');
    expect((await scripts.resolve('web/1')).source).toBe('changed');
  });

  it('saves numbered exec scripts in the session codemode folder', async () => {
    const { scripts, session } = setup();
    expect(await scripts.save('return 1;')).toEqual({ specifier: 'session:exec-1', path: `${session}/exec-1.ts` });
    expect(await scripts.save('return 2;')).toEqual({ specifier: 'session:exec-2', path: `${session}/exec-2.ts` });
    expect(fs.readFileSync(`${session}/exec-2.ts`, 'utf8')).toBe('return 2;');
  });

  it('resolves absolute, relative, session and active domain specifiers', async () => {
    const { scripts, session, plugin } = setup();
    await scripts.save('return "one";');
    fs.writeFileSync(`${session}/helper.ts`, 'return "helper";');
    const resolved = async (specifier: string) => (await scripts.resolve(specifier, ['web'])).id;
    expect(await resolved(`${session}/exec-1.ts`)).toBe(`${session}/exec-1.ts`);
    expect(await resolved('./helper')).toBe(`${session}/helper.ts`);
    expect(await resolved('helper.ts')).toBe(`${session}/helper.ts`);
    expect(await resolved('session:exec-1')).toBe(`${session}/exec-1.ts`);
    expect(await resolved('session:exec-1.ts')).toBe(`${session}/exec-1.ts`);
    expect(await scripts.resolve('web/titles', ['web'])).toEqual({
      id: `${plugin}/titles.ts`,
      source: expect.stringContaining('return 1'),
    });
    await expect(scripts.resolve('ops/deploy', ['web'])).rejects.toThrow(
      'Unknown script "ops/deploy". Available: web/titles, session:helper, session:exec-1.',
    );
    await expect(scripts.resolve('nothing', ['web'])).rejects.toThrow(/Unknown script "nothing"/u);
  });

  it('lists active domain scripts then session scripts newest first, within the limit', async () => {
    const { scripts, registration } = setup();
    for (let index = 0; index < 11; index += 1) await scripts.save(`return ${index};`);
    const listed = await scripts.list(['web']);
    expect(listed.map((entry) => entry.specifier).slice(0, 3)).toEqual([
      'web/titles',
      'session:exec-11',
      'session:exec-10',
    ]);
    expect(listed[0]?.description).toBe('Reads page titles.');
    expect(await scripts.list(['web'], 2)).toHaveLength(2);
    expect((await scripts.list()).map((entry) => entry.specifier)).toContain('ops/deploy');
    registration.dispose();
    expect((await scripts.list(['web']))[0]?.specifier).toBe('session:exec-11');
  });

  it('skips missing, empty and unreadable plugin folders without hiding the others', async () => {
    const { registry, scripts, plugin } = setup();
    const root = path.dirname(path.dirname(path.dirname(plugin)));
    const empty = path.join(root, 'plugins/empty/codemode');
    fs.mkdirSync(empty, { recursive: true });
    const notAFolder = path.join(root, 'plugins/broken/codemode');
    fs.mkdirSync(path.dirname(notAFolder), { recursive: true });
    fs.writeFileSync(notAFolder, 'not a folder');
    registry.registerScripts('test', { domain: 'missing', directory: path.join(root, 'plugins/missing/codemode') });
    registry.registerScripts('test', { domain: 'empty', directory: empty });
    registry.registerScripts('test', { domain: 'broken', directory: notAFolder });
    expect((await scripts.list()).map((entry) => entry.specifier)).toEqual(['web/titles', 'ops/deploy']);
    await expect(scripts.resolve('missing/x')).rejects.toThrow('Available: web/titles, ops/deploy.');
  });

  it('lets the first of two same-domain folders win both the import and the single discovery entry', async () => {
    const { registry, scripts, plugin } = setup();
    const root = path.dirname(path.dirname(path.dirname(plugin)));
    const pending = path.join(root, 'profile-scripts/ponytail/pending/s1');
    const permanent = path.join(root, 'profile-scripts/ponytail');
    fs.mkdirSync(pending, { recursive: true });
    fs.writeFileSync(path.join(pending, 'greet.ts'), '/** Pending. */\nreturn 2;');
    fs.writeFileSync(path.join(permanent, 'greet.ts'), '/** Permanent. */\nreturn 1;');
    fs.writeFileSync(path.join(permanent, 'other.ts'), 'return 3;');
    registry.registerScripts('test', { domain: 'profile', directory: pending, localOnly: true });
    registry.registerScripts('test', { domain: 'profile', directory: permanent, localOnly: true });

    const profile = (await scripts.list([])).filter((entry) => entry.specifier.startsWith('profile/'));
    expect(profile.map((entry) => `${entry.specifier}: ${entry.description}`)).toEqual([
      'profile/greet: Pending.',
      'profile/other: return 3;',
    ]);
    expect((await scripts.resolve('profile/greet', [])).id).toBe(`${pending}/greet.ts`);
    expect((await scripts.resolve('profile/other', [])).id).toBe(`${permanent}/other.ts`);
  });

  it('keeps files under the profile storage boundary private regardless of which profile is selected', async () => {
    const { registry, scripts, plugin } = setup();
    const boundary = path.join(plugin, 'profile-scripts');
    const permanent = path.join(boundary, 'ponytail');
    const pending = path.join(permanent, 'pending/s1');
    fs.mkdirSync(pending, { recursive: true });
    const saved = path.join(pending, 'private.ts');
    fs.writeFileSync(saved, 'return 42;');
    fs.writeFileSync(path.join(boundary, 'root.ts'), 'return 0;');
    registry.registerScripts('test', { domain: 'profile', directory: boundary, boundaryOnly: true });
    expect((await scripts.list()).map(({ specifier }) => specifier)).not.toContain('profile/root');
    await expect(scripts.resolve(path.join(boundary, 'root.ts'))).rejects.toThrow('not available to this session');
    await expect(scripts.resolve(saved)).rejects.toThrow('not available to this session');
    await expect(scripts.resolve(saved, undefined, { remote: true })).rejects.toThrow('local-only');
    await expect(scripts.resolve(saved.replace('profile-scripts', 'PROFILE-SCRIPTS'))).rejects.toThrow(
      'not available to this session',
    );
    registry.registerScripts('test', { domain: 'profile', directory: permanent, localOnly: true });
    await expect(scripts.resolve('profile/private')).rejects.toThrow('Unknown script');
    await expect(scripts.resolve('profile/pending/s1/private')).rejects.toThrow('Unknown script');
    await expect(scripts.resolve(saved)).rejects.toThrow('not available to this session');
    registry.registerScripts('test', { domain: 'overlap', directory: pending });
    const remote = { remote: true };
    await expect(scripts.resolve('overlap/private', undefined, remote)).rejects.toThrow('local-only');
    expect((await scripts.list(undefined, undefined, remote)).map(({ specifier }) => specifier)).not.toContain(
      'overlap/private',
    );
    const fallback = path.join(plugin, 'private.ts');
    fs.writeFileSync(fallback, 'return 1;');
    registry.registerScripts('test', { domain: 'overlap', directory: plugin });
    expect((await scripts.resolve('overlap/private', undefined, remote)).id).toBe(fallback);
    registry.registerScripts('test', { domain: 'profile', directory: pending, localOnly: true });
    expect((await scripts.resolve(saved)).source).toBe('return 42;');
    expect((await scripts.resolve('profile/private')).id).toBe(saved);
  });

  it('shows a local-only folder to local callers whatever the domains, and never to remote ones', async () => {
    const { registry, scripts, plugin, session } = setup();
    const root = path.dirname(path.dirname(path.dirname(plugin)));
    const own = path.join(root, 'profile-scripts/ponytail');
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'greet.ts'), '/** Says hello. */\nreturn "hi";');
    fs.writeFileSync(path.join(own, 'chain.ts'), 'return 1;');
    registry.registerScripts('test', { domain: 'profile', directory: own, localOnly: true });
    expect(registry.listScripts().find((source) => source.directory === own)).toEqual({
      domain: 'profile',
      directory: own,
      localOnly: true,
    });
    await scripts.save('return 1;');

    // Local: visible with no domains selected, and with unrelated ones.
    expect((await scripts.list([])).map((entry) => entry.specifier)).toContain('profile/greet');
    expect((await scripts.resolve('profile/greet', ['ops'])).id).toBe(`${own}/greet.ts`);

    // Remote: not listed, and no spelling of a path inside the folder is read.
    const remote = { remote: true };
    expect((await scripts.list(['web'], undefined, remote)).map((entry) => entry.specifier)).not.toContain(
      'profile/greet',
    );
    await expect(scripts.resolve('profile/greet', ['web'], remote)).rejects.toThrow('Unknown script');
    await expect(scripts.resolve(`${own}/greet.ts`, ['web'], remote)).rejects.toThrow('local-only');
    await expect(
      scripts.resolve(`${plugin}/../../../profile-scripts/ponytail/greet.ts`, ['web'], remote),
    ).rejects.toThrow('local-only');
    await expect(scripts.resolve(`session:../../profile-scripts/ponytail/greet`, ['web'], remote)).rejects.toThrow(
      'local-only',
    );

    // Domain and session scripts behave as before for remote callers.
    expect((await scripts.resolve('web/titles', ['web'], remote)).id).toBe(`${plugin}/titles.ts`);
    expect((await scripts.resolve('session:exec-1', ['web'], remote)).id).toBe(`${session}/exec-1.ts`);
  });
});

describe('createCodemodeTools with scripts', () => {
  const execution = (domains: string[]) =>
    ({ sessionId: 's', cwd: '/', selection: { domains } }) as unknown as PoHeadlessExecutionContext;

  it.each(['foreground', 'background'] as const)(
    'saves the full %s console log and returns a head and tail',
    async (mode) => {
      const { registry, scripts, session } = setup();
      const lines = [
        'first message',
        ...Array.from({ length: 120 }, () => 'x'.repeat(100)),
        'only in the file',
        ...Array.from({ length: 120 }, () => 'y'.repeat(100)),
        '[warn] last message',
      ];
      const isolate: PoIsolateService = {
        abiVersion: 1,
        liveObjects: true,
        async run(request) {
          const console = request.globals.console as Pick<Console, 'log' | 'warn'>;
          for (const line of lines.slice(0, -1)) console.log(line);
          console.warn('last message');
          return { ok: true, value: 'done' };
        },
      };
      const tools = createCodemodeTools({ registry, isolate: () => isolate, scripts });
      type Result = Awaited<ReturnType<typeof tools.exec.execute>>;
      const admitMessage = vi.fn(async (_message: { text: string; details: { result: Result } }) => undefined);
      const context = { ...execution([]), session: { admitMessage } } as unknown as PoHeadlessExecutionContext;
      try {
        let result: Result;
        if (mode === 'foreground') {
          result = await tools.exec.execute('probe', { code: 'probe' }, undefined, undefined, context);
        } else {
          await tools.exec.execute('probe', { code: 'probe', background: true }, undefined, undefined, context);
          await vi.waitFor(() => expect(admitMessage).toHaveBeenCalledOnce());
          result = admitMessage.mock.calls[0]![0].details.result;
        }
        const { logPath } = result.details as { logPath: string };
        expect(path.dirname(logPath)).toBe(session);
        expect(path.extname(logPath)).toBe('.log');
        expect(fs.readFileSync(logPath, 'utf8')).toBe(`${lines.join('\n')}\ndone\n`);
        const preview = result.content[0];
        if (preview?.type !== 'text') throw new Error('Expected a text preview.');
        expect(preview.text.length).toBeLessThanOrEqual(16_384);
        expect(preview.text).toMatch(
          /^first message[\s\S]+\[\.\.\. \d+ lines? \(\d+ bytes\) omitted \.\.\.\][\s\S]+\[warn\] last message\ndone$/u,
        );
        expect(preview.text).not.toContain('only in the file');
        expect(result.content).toContainEqual({ type: 'text', text: `\nFull result: ${logPath}` });
        if (mode === 'background') expect(admitMessage.mock.calls[0]![0].text).toContain(`Full result: ${logPath}`);
      } finally {
        await tools.dispose();
      }
    },
  );
  it('saves the script even when it fails, reports where, and imports through the active domains', async () => {
    const { registry, scripts, session } = setup();
    let imported: unknown;
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      async run(request) {
        imported = await request.resolveImport?.('web/titles');
        return { ok: false, error: { kind: 'error', name: 'Error', message: 'bad' } };
      },
    };
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate, scripts });
    const result = await exec.execute(
      'a',
      { code: 'throw new Error("bad")' },
      undefined,
      undefined,
      execution(['web']),
    );
    expect(result).toMatchObject({
      isError: true,
      content: [{ text: 'Error: bad' }, { text: `\nSaved as session:exec-1 (${session}/exec-1.ts)` }],
    });
    expect(result.content.map((part) => (part.type === 'text' ? part.text : '')).join('')).toContain(
      'Error: bad\nSaved as',
    );
    expect(fs.readFileSync(`${session}/exec-1.ts`, 'utf8')).toBe('throw new Error("bad")');
    expect(imported).toMatchObject({ id: expect.stringContaining('titles.ts') });
    expect(exec.description).toContain('await import(specifier)');
    expect(result.details).toMatchObject({ script: { specifier: 'session:exec-1', path: `${session}/exec-1.ts` } });
  });

  it('strips terminal colors from compile errors and names the saved file to edit and rerun', async () => {
    const { registry, scripts, session } = setup();
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      async run() {
        return {
          ok: false,
          error: {
            kind: 'compile',
            name: 'SyntaxError',
            message: '\u001b[31m[PARSE_ERROR]\u001b[0m Expected a semicolon',
          },
        };
      },
    };
    const { exec } = createCodemodeTools({ registry, isolate: () => isolate, scripts });
    const result = await exec.execute('a', { code: 'const b = 2 3' }, undefined, undefined, execution([]));
    const text = result.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
    expect(text).not.toContain('\u001b');
    expect(text).toContain('SyntaxError: [PARSE_ERROR] Expected a semicolon');
    expect(text).toContain(
      `Edit ${session}/exec-1.ts with files.edit, then rerun it with run_script({ path: '${session}/exec-1.ts' }).`,
    );
    expect(result.details).toMatchObject({ failure: { kind: 'validation' }, script: { specifier: 'session:exec-1' } });
  });

  it('refuses specifiers that climb out of their script folder', async () => {
    const { scripts, session } = setup();
    fs.mkdirSync(session, { recursive: true });
    fs.writeFileSync(path.join(session, '..', 'escape.ts'), 'return 1;');
    for (const specifier of ['session:../escape', './../escape.ts', '../escape.ts', 'web/../../escape'])
      await expect(scripts.resolve(specifier)).rejects.toThrow(/cannot leave their folder/u);
    expect(scripts.specifierFor(`${session}/exec-4.ts`)).toBe('session:exec-4');
    expect(scripts.specifierFor('/elsewhere/exec-4.ts')).toBe('/elsewhere/exec-4.ts');
  });

  describe('run_script', () => {
    const recorder = () => {
      const sources: string[] = [];
      const globals: Record<string, unknown>[] = [];
      const isolate: PoIsolateService = {
        abiVersion: 1,
        liveObjects: true,
        async run(request) {
          sources.push(request.source);
          globals.push(request.globals);
          return request.source.includes('bad')
            ? { ok: false, error: { kind: 'compile', name: 'SyntaxError', message: 'bad' } }
            : { ok: true, value: 'fixed' };
        },
      };
      return { isolate, sources, globals };
    };

    it('binds inline input on the first run of a reusable script', async () => {
      const { registry, scripts, env } = setup();
      const { isolate, globals } = recorder();
      const tools = createCodemodeTools({ registry, isolate: () => isolate, scripts, fs: () => env });
      await tools.exec.execute('a', { code: 'return args', args: 'pwd' }, undefined, undefined, execution([]));
      expect(globals[0]).toHaveProperty('args', 'pwd');
    });

    it.each([
      [{ code: 'return args' }, undefined],
      [
        { code: 'return args', args: { n: 1, text: '"\u2028' } },
        { n: 1, text: '"\u2028' },
      ],
    ])('carries input as data to hosts without live objects: %j', async (parameters, expected) => {
      const { registry, scripts, env } = setup();
      const { isolate } = recorder();
      const run = vi.fn(isolate.run);
      const tools = createCodemodeTools({
        registry,
        isolate: () => ({ ...isolate, liveObjects: false, run }),
        scripts,
        fs: () => env,
      });
      await tools.exec.execute('a', parameters, undefined, undefined, execution([]));
      const request = run.mock.calls[0]![0];
      expect(request.globals.args).toEqual({});
      expect(runInNewContext(`(${request.guestSources!.args})()`)).toEqual(expected);
    });

    it('reruns an edited saved script without saving a new copy', async () => {
      const { registry, scripts, session, env } = setup();
      const { isolate, sources, globals } = recorder();
      const tools = createCodemodeTools({ registry, isolate: () => isolate, scripts, fs: () => env });
      await tools.exec.execute('a', { code: 'bad' }, undefined, undefined, execution([]));
      fs.writeFileSync(`${session}/exec-1.ts`, 'return "fixed";');
      const result = await tools.runScript.execute(
        'b',
        { path: `${session}/exec-1.ts`, args: { n: 1 } },
        undefined,
        undefined,
        execution([]),
      );
      expect(result.isError).toBeUndefined();
      expect(result.content.map((part) => (part.type === 'text' ? part.text : '')).join('')).toBe(
        `fixed\nSaved as session:exec-1 (${session}/exec-1.ts)`,
      );
      expect(result.details).toMatchObject({ script: { specifier: 'session:exec-1', path: `${session}/exec-1.ts` } });
      expect(sources).toEqual(['bad', 'return "fixed";']);
      expect(globals[0]).toHaveProperty('args', undefined);
      expect(globals[1]).toMatchObject({ args: { n: 1 } });
      expect(fs.readdirSync(session).filter((name) => name.endsWith('.ts'))).toEqual(['exec-1.ts']);
      const bySpecifier = await tools.runScript.execute(
        'c',
        { path: 'session:exec-1' },
        undefined,
        undefined,
        execution([]),
      );
      expect(bySpecifier.isError).toBeUndefined();
      await tools.dispose();
    });

    it('refuses missing, non-.ts, blocked and restricted targets without running', async () => {
      const { registry, scripts, session, env, plugin } = setup();
      const { isolate, sources } = recorder();
      registry.registerScripts('test', {
        domain: 'private',
        directory: path.join(plugin, '..', 'local'),
        localOnly: true,
      });
      fs.mkdirSync(path.join(plugin, '..', 'local', 'nested'), { recursive: true });
      fs.writeFileSync(path.join(plugin, '..', 'local', 'nested', 'hidden.ts'), 'return 1;');
      fs.mkdirSync(session, { recursive: true });
      fs.writeFileSync(`${session}/notes.txt`, 'return 1;');
      const tools = createCodemodeTools({ registry, isolate: () => isolate, scripts, fs: () => env });
      const refusals = [
        await tools.runScript.execute('a', { path: 'session:missing' }, undefined, undefined, execution([])),
        await tools.runScript.execute('b', { path: `${session}/notes.txt` }, undefined, undefined, execution([])),
        await tools.runScript.execute(
          'c',
          { path: path.join(plugin, '..', 'local', 'nested', 'hidden.ts') },
          undefined,
          undefined,
          execution([]),
        ),
        await tools.runScript.execute('d', { path: 'session:missing' }, undefined, undefined, {
          ...execution([]),
          caller: 'child',
          restrictedTools: ['read'],
        } as unknown as PoHeadlessExecutionContext),
      ];
      for (const refusal of refusals) {
        expect(refusal.isError).toBe(true);
        expect(refusal.details).toMatchObject({ recovery: { status: 'refused', started: false } });
      }
      expect(sources).toEqual([]);
      const remote = createCodemodeTools({
        registry,
        isolate: () => isolate,
        scripts,
        fs: () => env,
        allowBackground: false,
      });
      expect(
        (await remote.runScript.execute('e', { path: 'session:missing' }, undefined, undefined, execution([]))).isError,
      ).toBe(true);
      await tools.dispose();
      await remote.dispose();
    });

    it('refuses background for subagents and reports the saved file when a background rerun finishes', async () => {
      const { registry, scripts, session, env } = setup();
      const { isolate } = recorder();
      fs.mkdirSync(session, { recursive: true });
      fs.writeFileSync(`${session}/exec-1.ts`, 'return "fixed";');
      const tools = createCodemodeTools({ registry, isolate: () => isolate, scripts, fs: () => env });
      const child = await tools.runScript.execute(
        'a',
        { path: 'session:exec-1', background: true },
        undefined,
        undefined,
        { ...execution([]), caller: 'child' } as unknown as PoHeadlessExecutionContext,
      );
      expect(child.isError).toBe(true);
      const admitMessage = vi.fn(async (_message: { text: string }) => undefined);
      const main = {
        ...execution([]),
        caller: 'main',
        session: { admitMessage },
      } as unknown as PoHeadlessExecutionContext;
      const started = await tools.runScript.execute(
        'b',
        { path: 'session:exec-1', background: true },
        undefined,
        undefined,
        main,
      );
      expect(started.details).toMatchObject({ id: expect.any(String) });
      await vi.waitFor(() => expect(admitMessage).toHaveBeenCalledOnce());
      expect(admitMessage.mock.calls[0]![0].text).toContain(`Saved as session:exec-1 (${session}/exec-1.ts)`);
      await tools.dispose();
    });
  });

  it('discovers session and domain scripts with descriptions, caps the list and searches them', async () => {
    const { registry, scripts, env } = setup();
    const reads = vi.spyOn(env, 'readTextFile');
    for (let index = 0; index < 25; index += 1) await scripts.save(`/** Step ${index}. */\nreturn ${index};`);
    const isolate: PoIsolateService = { abiVersion: 1, liveObjects: true, run: async () => ({ ok: true, value: 1 }) };
    const { discover } = createCodemodeTools({ registry, isolate: () => isolate, scripts });
    await discover.execute('types', { namespace: 'unknown' }, undefined, undefined, execution(['web']));
    expect(reads).not.toHaveBeenCalled();
    const index = await discover.execute('a', {}, undefined, undefined, execution(['web']));
    expect(reads).toHaveBeenCalledTimes(20);
    const body = (index.content[0] as { text: string }).text;
    expect(body).toContain('No namespaces are registered in this session.');
    expect(body).toContain('- web/titles: Reads page titles.');
    expect(body).toContain('- session:exec-25: Step 24.');
    expect(body).not.toContain('ops/deploy');
    expect(body).toContain('...and 6 more; use discover({ query }) to search.');
    const hits = await discover.execute('b', { query: 'page titles' }, undefined, undefined, execution(['web']));
    expect(hits.content[0]).toMatchObject({ text: 'script web/titles: Reads page titles.' });
    const edge = createCodemodeTools({ registry, isolate: () => ({ ...isolate, liveObjects: false }), scripts });
    const edgeIndex = await edge.discover.execute('c', {}, undefined, undefined, execution(['web']));
    expect(edgeIndex.content[0]).toMatchObject({ text: expect.not.stringContaining('web/titles') });
  });

  it('updates discovered domain scripts without changing the exec declaration', async () => {
    const { registry, registration, scripts } = setup();
    await scripts.save('return 1;');
    const isolate: PoIsolateService = { abiVersion: 1, liveObjects: true, run: async () => ({ ok: true, value: 1 }) };
    const tools = createCodemodeTools({ registry, isolate: () => isolate, scripts });
    const declaration = JSON.stringify(tools.exec);
    const index = () => tools.discover.execute('d', {}, undefined, undefined, execution(['web']));
    expect((await index()).content[0]).toMatchObject({ text: expect.stringContaining('web/titles') });
    expect(tools.exec.description).not.toContain('session:exec-1');
    registration.dispose();
    expect((await index()).content[0]).toMatchObject({ text: expect.not.stringContaining('web/titles') });
    expect(JSON.stringify(tools.exec)).toBe(declaration);
    await tools.dispose();
  });

  it('keeps local-only scripts out of the exec description and remote imports, including nested ones', async () => {
    const { registry, scripts, plugin } = setup();
    const own = path.join(path.dirname(path.dirname(path.dirname(plugin))), 'profile-scripts/ponytail');
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'greet.ts'), 'return "hi";');
    registry.registerScripts('test', { domain: 'profile', directory: own, localOnly: true });
    const imports: { specifier: string; outcome: string }[] = [];
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      async run(request) {
        // A script importing another goes through the same resolver with the same caller.
        for (const specifier of ['profile/greet', `${own}/greet.ts`]) {
          try {
            await request.resolveImport?.(specifier);
            imports.push({ specifier, outcome: 'ok' });
          } catch (error) {
            imports.push({ specifier, outcome: error instanceof Error ? error.message : String(error) });
          }
        }
        return { ok: true, value: 1 };
      },
    };
    const tools = createCodemodeTools({ registry, isolate: () => isolate, scripts });
    expect(tools.exec.description).not.toContain('profile/greet');

    const remote = { ...execution(['web']), mcpSkills: [] } as unknown as PoHeadlessExecutionContext;
    await tools.exec.execute('r', { code: 'x' }, undefined, undefined, remote);
    expect(imports.splice(0)).toEqual([
      { specifier: 'profile/greet', outcome: expect.stringContaining('Unknown script') },
      { specifier: `${own}/greet.ts`, outcome: 'Remote callers cannot import local-only scripts.' },
    ]);
    const remoteIndex = await tools.discover.execute('d', {}, undefined, undefined, remote);
    expect(remoteIndex.content[0]).toMatchObject({ text: expect.not.stringContaining('profile/greet') });

    await tools.exec.execute('l', { code: 'x' }, undefined, undefined, execution([]));
    expect(imports.map((entry) => entry.outcome)).toEqual(['ok', 'ok']);
    await tools.dispose();
  });
});
