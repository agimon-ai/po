import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import { createScaffoldLibrary } from '../../../src/services/scaffoldLibrary';
import { scaffoldAuthorApproval } from '../../../src/services/scaffoldNamespace';
import { createScaffoldSettingsApi } from '../../../src/services/scaffoldSettingsApi';
import { createScaffoldTemplates } from '../../../src/services/scaffoldTemplates';
import type { ScaffoldOutput, ScaffoldSetScope } from '../../../src/types/scaffold';
import { memoryFs } from '../../helpers/memoryFs';

const testPath = createNodePlatform().path;

const ROOT = '/repo';
const HOST = '/home/.po/scaffolds';
const signal = new AbortController().signal;
const BYTES = new Uint8Array([80, 75, 3, 4, 0, 255, 123, 123]);

const TITLE = '{ type: object, properties: { title: { type: string } }, required: [title] }';
const YAML = `boilerplate:
  - name: note
    targetFolder: notes
    includes: ["note.md->{{ title | kebabCase }}.md"]
    variables_schema: ${TITLE}
  - name: sheet
    destinations: [space, workspace]
    includes: ["blank.xlsx->{{ title | kebabCase }}.xlsx"]
    variables_schema: ${TITLE}
  - name: escape
    includes: ["note.md->{{ title }}"]
    variables_schema: ${TITLE}
  - name: project
    folder: '{{ title | kebabCase }}'
    includes: [note.md]
    variables_schema: ${TITLE}
features: []
`;
const SOURCES: Record<string, string | Uint8Array> = {
  'scaffold.yaml': YAML,
  'note.md': '# {{ title }}',
  'blank.xlsx': BYTES,
};
const readTemplate = async (file: string) => SOURCES[file] ?? '';

function setup() {
  const memory = memoryFs();
  memory.mkdir(ROOT);
  return {
    ...memory,
    templates: createScaffoldTemplates({
      path: testPath,
      workspaceRoot: ROOT,
      fs: memory.fs,
      confinedWrite: memory.confinedWrite,
      readTemplate,
    }),
  };
}

describe('scaffold core', () => {
  it('refuses a raw . or .. segment before normalizing can hide it', async () => {
    const { files, templates } = setup();
    for (const title of ['a/../b.md', '../b.md', './b.md', 'a/./b.md']) {
      await expect(templates.create({ boilerplate: 'escape', variables: { title } }, signal)).rejects.toThrow(
        'inside the workspace',
      );
    }
    await expect(
      templates.create({ boilerplate: 'note', targetFolder: 'notes/../x', variables: { title: 'a' } }, signal),
    ).rejects.toThrow('inside the workspace');
    expect(files.size).toBe(0);
  });

  it('copies bytes to the default writer and to a set writer unchanged, never through Liquid', async () => {
    const { files, templates } = setup();
    await templates.create({ boilerplate: 'sheet', variables: { title: 'Q3 Budget' } }, signal);
    // The bytes hold `{{`, which Liquid would refuse; they arrive as the same object.
    expect(files.get(`${ROOT}/q3-budget.xlsx`)).toBe(BYTES);

    const outputs: ScaffoldOutput[] = [];
    const customMemory = memoryFs();
    customMemory.mkdir(ROOT);
    const custom = createScaffoldTemplates({
      path: testPath,
      workspaceRoot: ROOT,
      fs: customMemory.fs,
      readTemplate,
      write: async (output) => {
        outputs.push(output);
        return output.files.map((file) => file.path);
      },
    });
    await custom.create({ boilerplate: 'sheet', variables: { title: 'other' } }, signal);
    expect(outputs[0]?.files[0]?.content).toBe(BYTES);
  });

  it('refuses a scaffold.yaml that is not text', async () => {
    const templates = createScaffoldTemplates({ path: testPath, fs: memoryFs().fs, readTemplate: async () => BYTES });
    await expect(templates.list()).rejects.toThrow('not text');
    const library = createScaffoldLibrary({
      path: testPath,
      fs: memoryFs().fs,
      packaged: () => [
        {
          source: { id: 'bin', label: 'Bin', description: '', readTemplate: async () => BYTES },
          origin: 'plugin',
          owner: 'x',
        },
      ],
    });
    expect((await library.list(signal))[0]?.error).toContain('not text');
  });

  it('plans paths and contents without writing, and only for a destination the template lists', async () => {
    const { files, templates } = setup();
    const plan = await templates.plan(
      { boilerplate: 'sheet', variables: { title: 'Q3 Budget' }, destination: 'space' },
      signal,
    );
    expect(plan).toEqual({
      destination: 'space',
      files: [{ path: 'q3-budget.xlsx', content: BYTES }],
      instruction: '',
    });
    expect(await templates.plan({ boilerplate: 'note', variables: { title: 'Hi there' } }, signal)).toMatchObject({
      destination: 'workspace',
      files: [{ path: 'notes/hi-there.md', content: '# Hi there' }],
    });
    expect(files.size).toBe(0);
    // Absent `destinations` means workspace and artifact, so an unannotated template stays out of a Space.
    await expect(
      templates.plan({ boilerplate: 'note', variables: { title: 'a' }, destination: 'space' }, signal),
    ).rejects.toThrow("destination: 'space'");
    await expect(
      templates.create({ boilerplate: 'sheet', variables: { title: 'a' }, destination: 'artifact' }, signal),
    ).rejects.toThrow("destination: 'artifact'");
    expect(
      (await templates.list()).map(({ name, destinations, fileCount }) => [name, destinations, fileCount]),
    ).toEqual([
      ['note', undefined, 1],
      ['sheet', ['space', 'workspace'], 1],
      ['escape', undefined, 1],
      ['project', undefined, 1],
    ]);
  });

  it('keeps the letters of any script in a file name, and refuses a name with none', async () => {
    const { templates } = setup();
    const stem = async (title: string) =>
      (await templates.plan({ boilerplate: 'note', variables: { title } }, signal)).files[0]!.path;
    expect(await stem('季度报告')).toBe('notes/季度报告.md');
    expect(await stem('年度 总结')).toBe('notes/年度-总结.md');
    expect(await stem('Báo cáo quý 3')).toBe('notes/báo-cáo-quý-3.md');
    // Decomposed marks are composed first, so they do not split a Vietnamese word.
    expect(await stem('Báo cáo'.normalize('NFD'))).toBe('notes/báo-cáo.md');
    expect(await stem('Q3 onboardingDropOff')).toBe('notes/q3-onboarding-drop-off.md');
    for (const title of ['!!!', '...', ' - ']) {
      await expect(stem(title)).rejects.toThrow('The name must contain at least one letter or number.');
      await expect(templates.create({ boilerplate: 'project', variables: { title } }, signal)).rejects.toThrow(
        'The name must contain at least one letter or number.',
      );
    }
  });

  it('still creates artifact:notes/note.md from a set with no destinations', async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'po-scaffold-core-')));
    try {
      const templates = createScaffoldTemplates({
        path: testPath,
        artifactRoot: base,
        fs: createNodePlatform().env(base),
        readTemplate,
      });
      const result = await templates.create(
        { boilerplate: 'note', variables: { title: 'note' }, destination: 'artifact' },
        signal,
      );
      expect(result.createdFiles).toEqual(['artifact:notes/note.md']);
      expect(readFileSync(path.join(base, 'notes/note.md'), 'utf8')).toBe('# note');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('prepared remove', () => {
  const draft = (scope: ScaffoldSetScope, id: string) => ({
    scope,
    id,
    label: id,
    description: '',
    files: { 'scaffold.yaml': YAML, 'note.md': '# {{ title }}', 'blank.xlsx': 'x' },
  });

  /** One filesystem seen from a host mount (no repository) and from a workspace mount. */
  function mounts() {
    const memory = memoryFs();
    const packaged = () => [
      {
        source: { id: 'docs', label: 'Docs', description: '', readTemplate },
        origin: 'builtin' as const,
        owner: 'po',
      },
    ];
    const directories = async () => ({ host: HOST });
    const host = createScaffoldLibrary({ path: testPath, fs: memory.fs, packaged, directories });
    const workspace = createScaffoldLibrary({
      path: testPath,
      fs: memory.fs,
      packaged,
      directories,
      workspaceRoot: ROOT,
    });
    const call = (scope: 'host' | 'workspace', url: string, init?: RequestInit) =>
      createScaffoldSettingsApi(() => ({
        library: scope === 'host' ? host : workspace,
        scope,
        host: 'computer',
      }))
        .start({} as never)
        .fetch(new Request(`http://po.test${url}`, init));
    return { ...memory, host, workspace, call };
  }

  it('names the outcome at the mount that asks: active, off or none', async () => {
    const { host, workspace } = mounts();
    for (const [library, scope] of [
      [host, 'host'],
      [workspace, 'workspace'],
    ] as const) {
      await library.save(draft(scope, 'docs'), signal);
      await library.save(draft(scope, `solo-${scope}`), signal);
      expect((await library.prepareRemove({ scope, id: 'docs' }, signal)).outcome).toBe('active');
      expect((await library.prepareRemove({ scope, id: `solo-${scope}` }, signal)).outcome).toBe('none');
      await library.setEnabled({ scope, id: 'docs', enabled: false }, signal);
      expect((await library.prepareRemove({ scope, id: 'docs' }, signal)).outcome).toBe('off');
      await library.setEnabled({ scope, id: 'docs', enabled: true }, signal);
    }
    // A repository that turned the set off does not change what the host page says.
    await workspace.setEnabled({ scope: 'workspace', id: 'docs', enabled: false }, signal);
    expect((await host.prepareRemove({ scope: 'host', id: 'docs' }, signal)).outcome).toBe('active');
  });

  it('removes only with the prepared baseline, and answers 409 once the set or its outcome changed', async () => {
    const { host, files, call } = mounts();
    await host.save(draft('host', 'docs'), signal);
    const prepared = (await (await call('host', '/sets/removal?id=docs')).json()) as {
      outcome: string;
      files: string[];
      baseline: unknown;
    };
    expect(prepared).toMatchObject({ outcome: 'active', files: ['blank.xlsx', 'note.md', 'scaffold.yaml'] });
    const remove = (baseline: unknown) =>
      call('host', `/sets?id=docs&baseline=${encodeURIComponent(JSON.stringify(baseline))}`, { method: 'DELETE' });

    expect((await call('host', '/sets?id=docs', { method: 'DELETE' })).status).toBe(400);
    expect((await call('host', '/sets?id=docs&baseline=nope', { method: 'DELETE' })).status).toBe(400);
    expect((await call('host', '/sets/removal?id=missing')).status).toBe(409);

    // The outcome the person confirmed no longer holds: the set is now off.
    await host.setEnabled({ scope: 'host', id: 'docs', enabled: false }, signal);
    const stale = await remove(prepared.baseline);
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: string }).error).toContain('changed since approval');
    expect(files.has(`${HOST}/docs/scaffold.yaml`)).toBe(true);

    const fresh = (await (await call('host', '/sets/removal?id=docs')).json()) as {
      outcome: string;
      baseline: unknown;
    };
    expect(fresh.outcome).toBe('off');
    const removed = await remove(fresh.baseline);
    expect(removed.status).toBe(200);
    expect(files.has(`${HOST}/docs/scaffold.yaml`)).toBe(false);
  });

  it('shows the same card for a pending approval after a reconnect builds everything again', async () => {
    const { host, fs } = mounts();
    const input = (await scaffoldAuthorApproval('computer', host, signal).save.resolve!([draft('host', 'notes')]))[0];
    const card = await scaffoldAuthorApproval('computer', host, signal).save.describe!(input);
    // Nothing of the approval lives in the library: a new one over the same files describes the bound call alike.
    const again = createScaffoldLibrary({
      path: testPath,
      fs,
      packaged: () => [],
      directories: async () => ({ host: HOST }),
    });
    expect(await scaffoldAuthorApproval('computer', again, signal).save.describe!(input)).toEqual(card);
    expect(card.content).toContain('=== blank.xlsx ===\nx');
    const binary = draft('host', 'bin');
    binary.files['blank.xlsx'] = 'PK\0\u00ff';
    const approval = scaffoldAuthorApproval('computer', host, signal);
    await expect(approval.save.resolve!([binary])).rejects.toThrow('scaffold_input_invalid');
  });
});

describe('Templates in Settings', () => {
  const source = (file: string) => readFile(new URL(`../../../${file}`, import.meta.url), 'utf8');

  it('is one row named Templates in every locale, at the ids old links use', async () => {
    const host = await source('src/extensions/(frontend)/setting/scaffolds.panel.web.tsx');
    const repository = await source('src/extensions/workspaces/(frontend)/repository-settings-panel/scaffolds.web.tsx');
    for (const panel of [host, repository]) expect(panel.match(/label: '([^']+)'/gu)).toEqual(["label: 'Templates'"]);
    for (const [locale, label] of [
      ['vi', 'Mẫu'],
      ['zh-CN', '模板'],
    ]) {
      const catalog = JSON.parse(await source(`locales/${locale}.json`)) as Record<string, string>;
      // The route ids stay `scaffolds` and `repository-scaffold`; only what people read changed.
      expect(catalog['plugin.scaffold.settingsPanels.scaffolds.label']).toBe(label);
      expect(catalog['plugin.scaffold.repositorySettings.panel.label']).toBe(label);
      expect(catalog['scaffold.help.label']).toBe(label);
    }
  });

  it('lets a host switch take a set out of Space, and keeps a repository switch to its own agents', async () => {
    const memory = memoryFs();
    const packaged = () => [
      { source: { id: 'docs', label: 'Docs', description: '', readTemplate }, origin: 'builtin' as const, owner: 'po' },
    ];
    const directories = async () => ({ host: HOST });
    // Space reads the host library: it has no repository, so no repository's choice reaches it.
    const space = createScaffoldLibrary({ path: testPath, fs: memory.fs, packaged, directories });
    const repository = createScaffoldLibrary({
      path: testPath,
      fs: memory.fs,
      packaged,
      directories,
      workspaceRoot: ROOT,
    });
    const on = async (library: typeof space) => (await library.list(signal))[0]!.enabled;

    await repository.setEnabled({ scope: 'workspace', id: 'docs', enabled: false }, signal);
    expect(await on(repository)).toBe(false);
    expect(await on(space)).toBe(true);
    await space.setEnabled({ scope: 'host', id: 'docs', enabled: false }, signal);
    expect(await on(space)).toBe(false);
  });
});
