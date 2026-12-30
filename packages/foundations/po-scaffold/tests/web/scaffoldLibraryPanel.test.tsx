// @vitest-environment jsdom
import { registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/web';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { ScaffoldLibraryPanel } from '../../src/extensions/(frontend)/setting/_components/ScaffoldLibraryPanel';
import { ScaffoldLibraryView } from '../../src/extensions/(frontend)/setting/_components/ScaffoldLibraryView';
import { createScaffoldLibrary } from '../../src/services/scaffoldLibrary';
import { createScaffoldSettingsApi } from '../../src/services/scaffoldSettingsApi';
import type { ScaffoldSetView } from '../../src/types/scaffold';
import { memoryFs } from '../helpers/memoryFs';

const testPath = createNodePlatform().path;

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const set = (id: string, origin: ScaffoldSetView['origin'], enabled = true): ScaffoldSetView => ({
  id,
  label: `Set ${id}`,
  description: '',
  origin,
  enabled,
  templates: [
    {
      name: `${id}-starter`,
      kind: 'boilerplate',
      description: 'Starts one',
      variablesSchema: { type: 'object', properties: { title: {}, tone: {} }, required: ['title'] },
      fileCount: 1,
    },
  ],
  ...(origin === 'workspace' ? { path: `.po/scaffolds/${id}`, files: ['scaffold.yaml'] } : {}),
});

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  document.body.innerHTML = '';
});

async function mount(children: ReactNode) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(children));
  cleanup = () => act(() => root.unmount());
  return container;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
};
const dialogButton = (name: string) =>
  [...document.querySelectorAll('[role="dialog"] button')].find((entry) => entry.textContent === name);
const button = (name: string) =>
  [...document.querySelectorAll('button')].find((candidate) =>
    (candidate.getAttribute('aria-label') ?? candidate.textContent)?.includes(name),
  );

it('reads with the plain request, changes with step-up, and shows a refused change plainly', async () => {
  let sets = [set('docs', 'builtin'), set('notes', 'workspace')];
  const baseline = { target: '/repo/.po/scaffolds/notes', digest: 'd1', impact: '{}' };
  const request = vi.fn(async (input: string) =>
    input.includes('/removal')
      ? json({ outcome: 'none', activeAfter: null, files: ['scaffold.yaml'], baseline })
      : json({ scope: 'workspace', sets }),
  );
  const requestWithStepUp = vi.fn(async (input: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const { id, enabled } = JSON.parse(init.body as string) as { id: string; enabled: boolean };
      sets = sets.map((entry) => (entry.id === id ? { ...entry, enabled } : entry));
      return json({ scope: 'workspace', sets });
    }
    expect(input).toContain('id=notes');
    // The remove carries the baseline its confirmation was prepared with.
    expect(JSON.parse(new URL(input, 'http://po.test').searchParams.get('baseline') ?? 'null')).toEqual(baseline);
    return json({ error: 'The folder is in use.' }, 409);
  });

  const page = await mount(createElement(ScaffoldLibraryPanel, { request, requestWithStepUp, repositoryId: 'repo-1' }));
  expect(request).toHaveBeenCalledWith(expect.stringContaining('repo-1'));
  expect(page.textContent).toContain('Set docs');
  expect(page.textContent).toContain('1 starter, 0 features');

  await click(page.querySelector('[aria-label="Agents in this repository can use Set docs"]'));
  expect(requestWithStepUp).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ method: 'PUT' }));
  expect(
    page.querySelector('[aria-label="Agents in this repository can use Set docs"]')?.getAttribute('aria-checked'),
  ).toBe('false');

  // A built-in set opens to its templates and variables, with nothing to remove.
  await click(button('Open Set docs'));
  expect(page.textContent).toContain('docs-starter');
  expect(page.textContent).toContain('tone?');
  expect(button('Remove set')).toBeUndefined();
  await click(button('All template sets'));

  // This repository's own set can be removed, after confirming.
  await click(button('Open Set notes'));
  expect(page.textContent).toContain('.po/scaffolds/notes');
  await click(button('Remove set'));
  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog?.textContent).toContain('Remove "Set notes" from this repository?');
  expect(dialog?.textContent).toContain(
    'This deletes its files and cannot be undone. Nothing else provides "Set notes".',
  );
  await click(dialogButton('Remove'));
  // A refusal that is not about a changed set closes the dialog and says why.
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(page.querySelector('[role="alert"]')?.textContent).toBe('The folder is in use.');
  expect(page.textContent).toContain('Set notes');
});

it("on a hosted service, changes the person's own level and keeps org choices to org members", async () => {
  let sets = [{ ...set('docs', 'builtin'), hostEnabled: true }, set('mine', 'personal')];
  const bodies: unknown[] = [];
  const removed: string[] = [];
  let host: 'org' | undefined = 'org';
  const request = vi.fn(async (input: string) =>
    input.includes('/removal')
      ? json({ outcome: 'none', activeAfter: null, files: [], baseline: { target: 't', digest: 'd', impact: '' } })
      : json({ scope: 'host', host, personal: true, sets }),
  );
  const requestWithStepUp = vi.fn(async (input: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(init.body as string) as { id: string; enabled: boolean };
      bodies.push(body);
      sets = sets.map((entry) => (entry.id === body.id ? { ...entry, enabled: body.enabled } : entry));
    } else {
      removed.push(input);
      sets = sets.filter((entry) => !input.includes(`id=${entry.id}`));
    }
    return json({ scope: 'host', host, personal: true, sets });
  });

  const page = await mount(createElement(ScaffoldLibraryPanel, { request, requestWithStepUp }));
  expect(page.textContent).toContain('Yours');
  await click(page.querySelector('[aria-label="Agents can use Set docs in your sessions"]'));
  expect(bodies).toEqual([{ id: 'docs', enabled: false, scope: 'personal' }]);

  await click(button('Open Set docs'));
  await click(page.querySelector('[aria-label="Everyone in your org can use Set docs"]'));
  expect(bodies[1]).toEqual({ id: 'docs', enabled: false, scope: 'host' });
  await click(button('All template sets'));

  await click(button('Open Set mine'));
  expect(page.textContent).toContain('Saved by you');
  expect(page.querySelector('[aria-label="Everyone in your org can use Set mine"]')).toBeNull();
  await click(button('Remove set'));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Remove "Set mine" from your sets?');
  await click(dialogButton('Remove'));
  expect(removed).toEqual([expect.stringMatching(/id=mine.*scope=personal/u)]);
  expect(request).toHaveBeenCalledWith(expect.stringMatching(/removal.*id=mine.*scope=personal/u));

  // Someone outside any org keeps their own switch and gets no org one.
  host = undefined;
  cleanup?.();
  const outside = await mount(createElement(ScaffoldLibraryPanel, { request, requestWithStepUp }));
  await click(button('Open Set docs'));
  expect(outside.querySelector('[aria-label="Everyone in your org can use Set docs"]')).toBeNull();
  expect(outside.querySelector('[aria-label="Agents can use Set docs in your sessions"]')).toBeTruthy();
});

it('says when the list cannot be read', async () => {
  const request = vi.fn(async () => json({ error: 'Settings are unreadable.' }, 409));
  const page = await mount(createElement(ScaffoldLibraryPanel, { request, requestWithStepUp: request }));
  expect(request).toHaveBeenCalledWith(expect.not.stringContaining('workspace'));
  expect(page.querySelector('[role="alert"]')?.textContent).toBe('Settings are unreadable.');
  // An unread list is not an empty one, and not one still loading.
  expect(page.textContent).not.toContain('No template sets yet');
  expect(page.querySelector('[role="status"]')).toBeNull();
  await click(button('Retry'));
  expect(request).toHaveBeenCalledTimes(2);
});

it('shows where a set comes from, why a broken one is off, and what replaces what', async () => {
  const broken = {
    ...set('notes', 'host'),
    templates: [],
    error: 'notes has no scaffold.yaml.',
    path: '/home/.po/scaffolds/notes',
  };
  const plugin = {
    ...set('slides', 'plugin'),
    owner: '@acme/slides',
    description: 'Decks',
    overrides: 'builtin' as const,
  };
  const page = await mount(
    createElement(ScaffoldLibraryView, { scope: 'host', sets: [plugin, broken], selected: 'notes' }),
  );
  expect(page.textContent).toContain("Can't be read");
  expect(page.querySelector('[role="alert"]')?.textContent).toBe(
    'This template set could not be read: notes has no scaffold.yaml.',
  );
  expect(page.querySelector('[aria-label="Agents can use Set notes"]')?.hasAttribute('disabled')).toBe(true);
  expect(page.textContent).toContain('Applies to every repository');
  expect(page.textContent).not.toContain('Templates');

  const list = await mount(createElement(ScaffoldLibraryView, { scope: 'workspace', sets: [plugin] }));
  expect(list.textContent).toContain('1 starter, 0 features from @acme/slides');
  expect(list.textContent).toContain('Replaces built in');
  const detail = await mount(
    createElement(ScaffoldLibraryView, { scope: 'workspace', sets: [plugin], selected: 'slides' }),
  );
  expect(detail.textContent).toContain('even if the set is off on this computer');
  expect(detail.textContent).toContain('@acme/slides');
  const loading = await mount(createElement(ScaffoldLibraryView, { scope: 'host' }));
  expect(loading.querySelector('[role="status"]')?.textContent).toContain('Loading');
});

it('translates computed template summaries and switch labels without changing set identifiers', async () => {
  const dispose = registerLocaleCatalog('zh-CN', {
    'scaffold.ui.starter': '{count} 个起始模板',
    'scaffold.ui.features': '{count} 个功能模板',
    'scaffold.ui.agentsCanUse': '智能体可使用 {value1}',
  });
  try {
    setLocale('zh-CN');
    const page = await mount(createElement(ScaffoldLibraryView, { scope: 'host', sets: [set('notes', 'host')] }));
    expect(page.textContent).toContain('1 个起始模板, 0 个功能模板');
    expect(page.querySelector('[role="switch"]')?.getAttribute('aria-label')).toBe('智能体可使用 Set notes');
    expect(page.querySelector('[data-testid="scaffold-set-notes"]')).not.toBeNull();
  } finally {
    dispose();
    resetLocaleForTests();
  }
});

it('updates built-in labels on locale switches but preserves external set labels and IDs', async () => {
  const dispose = registerLocaleCatalog('zh-CN', { 'scaffold.ui.builtinLabel': 'Po 扩展' });
  try {
    const builtin = { ...set('po-extension', 'builtin'), label: 'Po extension' };
    const external = { ...set('external', 'plugin'), label: 'External English label' };
    const page = await mount(createElement(ScaffoldLibraryView, { scope: 'host', sets: [builtin, external] }));
    expect(page.textContent).toContain('Po extension');
    await act(async () => setLocale('zh-CN'));
    expect(page.textContent).toContain('Po 扩展');
    expect(page.textContent).toContain('External English label');
    expect(page.querySelector('[data-testid="scaffold-set-po-extension"]')).not.toBeNull();
    await act(async () => setLocale('en'));
    expect(page.textContent).toContain('Po extension');
  } finally {
    dispose();
    resetLocaleForTests();
  }
});

const spaceSet = (id: string, origin: ScaffoldSetView['origin']): ScaffoldSetView => ({
  ...set(id, origin),
  templates: set(id, origin).templates.map((template) => ({ ...template, destinations: ['space', 'artifact'] })),
});

it('names what each switch governs: Space and agents at host and personal scope, only agents in a repository', async () => {
  const sets = [set('plain', 'builtin'), spaceSet('docs', 'builtin')];
  const labels = (page: Element) =>
    [...page.querySelectorAll('[role="switch"]')].map((entry) => entry.getAttribute('aria-label'));

  expect(labels(await mount(createElement(ScaffoldLibraryView, { scope: 'host', sets })))).toEqual([
    'Agents can use Set plain',
    'Use Set docs in Space and agent sessions',
  ]);
  expect(labels(await mount(createElement(ScaffoldLibraryView, { scope: 'host', personal: true, sets })))).toEqual([
    'Agents can use Set plain in your sessions',
    'Use Set docs in Space and your agent sessions',
  ]);
  expect(labels(await mount(createElement(ScaffoldLibraryView, { scope: 'workspace', sets })))).toEqual([
    'Agents in this repository can use Set plain',
    'Agents in this repository can use Set docs',
  ]);

  const host = await mount(createElement(ScaffoldLibraryView, { scope: 'host', sets, selected: 'docs' }));
  expect(host.textContent).toContain('Use this set in Space and agent sessions');
  expect(host.textContent).toContain('Also lists its templates in Space');
  const repository = await mount(createElement(ScaffoldLibraryView, { scope: 'workspace', sets, selected: 'docs' }));
  expect(repository.textContent).toContain('Agents in this repository can use this set');
  expect(repository.textContent).toContain('Space is not changed here');
  expect(repository.querySelector('[role="switch"]')?.getAttribute('aria-label')).toBe(
    'Agents in this repository can use Set docs',
  );
  expect((await mount(createElement(ScaffoldLibraryView, { scope: 'host', sets }))).textContent).toContain(
    'To add a template set, ask Po in Help mode. It appears here when saved.',
  );
});

it('moves a switch only after the host confirms, marks the row busy meanwhile, and shows a refusal on that row', async () => {
  let sets = [set('docs', 'builtin'), set('notes', 'host')];
  let answer: (response: Response) => void = () => {};
  const request = vi.fn(async () => json({ scope: 'host', host: 'computer', sets }));
  const requestWithStepUp = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
  const page = await mount(createElement(ScaffoldLibraryPanel, { request, requestWithStepUp }));
  const row = () => page.querySelector('[data-testid="scaffold-set-notes"]');
  const toggle = () => page.querySelector('[aria-label="Agents can use Set notes"]');

  await click(toggle());
  // Not optimistic: still on, and busy, until the host answers.
  expect(toggle()?.getAttribute('aria-checked')).toBe('true');
  expect(row()?.getAttribute('aria-busy')).toBe('true');
  sets = sets.map((entry) => (entry.id === 'notes' ? { ...entry, enabled: false } : entry));
  await act(async () => answer(json({ scope: 'host', sets })));
  expect(toggle()?.getAttribute('aria-checked')).toBe('false');
  expect(row()?.getAttribute('aria-busy')).toBe('false');

  await click(toggle());
  await act(async () => answer(json({ error: 'Settings are read-only.' }, 409)));
  expect(toggle()?.getAttribute('aria-checked')).toBe('false');
  expect(row()?.querySelector('[role="alert"]')?.textContent).toBe('Settings are read-only.');
  expect(page.querySelectorAll('[role="alert"]')).toHaveLength(1);
});

it('ignores a slower, older list, and reads again when the tab becomes visible', async () => {
  const answers: ((response: Response) => void)[] = [];
  const request = vi.fn(() => new Promise<Response>((resolve) => answers.push(resolve)));
  const page = await mount(createElement(ScaffoldLibraryPanel, { request, requestWithStepUp: request }));
  expect(page.querySelector('[role="status"]')?.textContent).toContain('Loading');

  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(request).toHaveBeenCalledTimes(2);
  await act(async () => answers[1]!(json({ scope: 'host', sets: [set('fresh', 'host')] })));
  await act(async () => answers[0]!(json({ scope: 'host', sets: [set('stale', 'host')] })));
  expect(page.textContent).toContain('Set fresh');
  expect(page.textContent).not.toContain('Set stale');
});

it('asks again with the fresh outcome when the set changed after the dialog opened', async () => {
  const sets = [{ ...set('docs', 'host'), overrides: 'builtin' as const }];
  let prepared = 0;
  const request = vi.fn(async (input: string) => {
    if (!input.includes('/removal')) return json({ scope: 'host', host: 'computer', sets });
    prepared += 1;
    return prepared === 1
      ? json({
          outcome: 'active',
          activeAfter: 'builtin',
          files: [],
          baseline: { target: 't', digest: 'old', impact: '' },
        })
      : json({
          outcome: 'off',
          activeAfter: 'builtin',
          files: [],
          baseline: { target: 't', digest: 'new', impact: '' },
        });
  });
  const sent: string[] = [];
  const requestWithStepUp = vi.fn(async (input: string) => {
    const digest = (JSON.parse(new URL(input, 'http://po.test').searchParams.get('baseline')!) as { digest: string })
      .digest;
    sent.push(digest);
    return digest === 'old'
      ? json({ error: 'Template set "docs" changed since approval.', changed: true }, 409)
      : json({ scope: 'host', host: 'computer', sets: [] });
  });
  const page = await mount(createElement(ScaffoldLibraryPanel, { request, requestWithStepUp }));
  await click(button('Open Set docs'));
  await click(button('Remove set'));
  const dialog = () => document.querySelector('[role="dialog"]');
  expect(dialog()?.textContent).toContain('Remove "Set docs" from this computer?');
  expect(dialog()?.textContent).toContain('"Set docs" (Built in) will be used instead.');
  expect(dialog()?.textContent).toContain('To pause your copy instead, turn it off.');
  expect(dialogButton('Turn it off')).toBeTruthy();

  await click(dialogButton('Remove'));
  expect(dialog()?.textContent).toContain('Something changed');
  expect(dialog()?.textContent).toContain('"Set docs" (Built in) stays, but it is turned off. Remove anyway?');
  expect(dialogButton('Turn it off')).toBeUndefined();
  expect(page.textContent).toContain('Set docs');

  await click(dialogButton('Remove'));
  expect(sent).toEqual(['old', 'new']);
  expect(dialog()).toBeNull();
  expect(page.textContent).toContain('No template sets yet');
});

it('offers to turn a set off instead of removing it', async () => {
  const onToggle = vi.fn();
  const onCancelRemove = vi.fn();
  await mount(
    createElement(ScaffoldLibraryView, {
      scope: 'host',
      personal: true,
      sets: [set('mine', 'personal')],
      removal: { id: 'mine', outcome: 'none' },
      onToggle,
      onCancelRemove,
    }),
  );
  await click(dialogButton('Turn it off'));
  expect(onToggle).toHaveBeenCalledWith('mine', false, 'personal');
  expect(onCancelRemove).toHaveBeenCalled();
});

it('shows Space reach only for 1-file space-enabled boilerplates (zero false Space-reach labels)', async () => {
  const falseFeature: ScaffoldSetView = {
    ...set('feature-only', 'builtin'),
    templates: [
      {
        name: 'f1',
        kind: 'feature',
        description: 'Feature with space destination',
        variablesSchema: {},
        destinations: ['space'],
        fileCount: 1,
      },
    ],
  };
  const multiFile: ScaffoldSetView = {
    ...set('multi-file', 'builtin'),
    templates: [
      {
        name: 'b2',
        kind: 'boilerplate',
        description: 'Two-file boilerplate',
        variablesSchema: {},
        destinations: ['space'],
        fileCount: 2,
      },
    ],
  };
  const eligible: ScaffoldSetView = {
    ...set('single-file', 'builtin'),
    templates: [
      {
        name: 'b1',
        kind: 'boilerplate',
        description: 'Single-file space boilerplate',
        variablesSchema: {},
        destinations: ['space'],
        fileCount: 1,
      },
    ],
  };

  const page = await mount(
    createElement(ScaffoldLibraryView, {
      scope: 'host',
      sets: [falseFeature, multiFile, eligible],
      selected: 'feature-only',
    }),
  );
  expect(page.textContent).not.toContain('Also lists its templates in Space');

  const multiPage = await mount(
    createElement(ScaffoldLibraryView, {
      scope: 'host',
      sets: [falseFeature, multiFile, eligible],
      selected: 'multi-file',
    }),
  );
  expect(multiPage.textContent).not.toContain('Also lists its templates in Space');

  const okPage = await mount(
    createElement(ScaffoldLibraryView, {
      scope: 'host',
      sets: [falseFeature, multiFile, eligible],
      selected: 'single-file',
    }),
  );
  expect(okPage.textContent).toContain('Also lists its templates in Space');
});

it('wires real Settings HTTP API for Sources toggle and explicit-scope nested personal overlay removal leaving host copy intact', async () => {
  const signal = new AbortController().signal;
  const HOST = '/home/.po/scaffolds';
  const PERSONAL = '/people/sam/scaffolds';
  const memory = memoryFs();
  const library = createScaffoldLibrary({
    path: testPath,
    fs: memory.fs,
    packaged: () => [
      {
        origin: 'builtin',
        owner: '@agimon-ai/po-scaffold',
        source: {
          id: 'docs',
          label: 'Documents',
          description: 'Built-in docs',
          readTemplate: async (file) =>
            file === 'scaffold.yaml'
              ? 'label: Documents\ndescription: Built-in docs\nboilerplate:\n  - name: report\n    includes: [report.md]\nfeatures: []\n'
              : '# Report',
        },
      },
      {
        origin: 'plugin',
        owner: '@acme/extra-docs',
        source: {
          id: 'extra-docs',
          label: 'Extra docs',
          description: 'Plugin docs',
          readTemplate: async (file) =>
            file === 'scaffold.yaml'
              ? 'extends: docs\nlabel: Extra docs\nboilerplate:\n  - name: prd\n    includes: [prd.md]\nfeatures: []\n'
              : '# PRD',
        },
      },
    ],
    directories: async () => ({ host: HOST, personal: PERSONAL }),
  });

  // Save both a host overlay and a personal overlay with the same sourceId extending docs.
  const overlayFiles = (body: string) => ({
    'scaffold.yaml':
      'extends: docs\nlabel: Team overlay\nboilerplate:\n  - name: brief\n    includes: [brief.md]\nfeatures: []\n',
    'brief.md': body,
  });
  await library.save(
    { scope: 'host', id: 'shared-overlay', label: 'Host overlay', description: '', files: overlayFiles('# Host') },
    signal,
  );
  await library.save(
    {
      scope: 'personal',
      id: 'shared-overlay',
      label: 'Personal overlay',
      description: '',
      files: overlayFiles('# Personal'),
    },
    signal,
  );

  const api = createScaffoldSettingsApi(() => ({ library, scope: 'host', host: 'org' }));
  const handler = api.start({} as never);
  const realFetch = vi.fn(async (input: string, init?: RequestInit) => {
    const parsed = new URL(input, 'http://po.test');
    const stripped = parsed.pathname.replace(/^.*\/scaffolds/u, '') || '/';
    return handler.fetch(new Request(`http://po.test${stripped}${parsed.search}`, init));
  });

  const page = await mount(createElement(ScaffoldLibraryPanel, { request: realFetch, requestWithStepUp: realFetch }));
  await vi.waitFor(() => {
    expect(button('Open Documents')).toBeTruthy();
  });
  await click(button('Open Documents'));

  // Sources section renders all contributing layers.
  expect(page.textContent).toContain('Sources');
  expect(page.querySelector('[data-testid="scaffold-layer-plugin-extra-docs"]')).toBeTruthy();
  expect(page.querySelector('[data-testid="scaffold-layer-personal-shared-overlay"]')).toBeTruthy();

  // 1-tap toggle disables only extra-docs while siblings remain active.
  const pluginSwitch = page.querySelector('[aria-label="Use source extra-docs"]');
  await click(pluginSwitch);
  await vi.waitFor(() => {
    expect(page.querySelector('[aria-label="Use source extra-docs"]')?.getAttribute('aria-checked')).toBe('false');
  });
  expect(page.querySelector('[aria-label="Use source docs"]')?.getAttribute('aria-checked')).toBe('true');

  // Removing the nested personal overlay sends scope=personal, shows per-key templateOutcomes, and leaves the host copy intact.
  const removePersonalBtn = page.querySelector('[aria-label="Remove shared-overlay from your sets"]');
  await click(removePersonalBtn);
  await vi.waitFor(() => {
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Remove "shared-overlay" from your sets?');
    expect(dialog?.textContent).toContain('boilerplate:brief');
  });
  await click(dialogButton('Remove'));
  await vi.waitFor(() => {
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
  expect(page.querySelector('[data-testid="scaffold-layer-personal-shared-overlay"]')).toBeNull();
  expect(page.querySelector('[data-testid="scaffold-layer-host-shared-overlay"]')).toBeTruthy();
});
