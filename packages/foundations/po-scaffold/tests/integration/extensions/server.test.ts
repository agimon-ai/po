import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createArtifactText } from '@agimon-ai/po-artifact/artifactFiles';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import {
  PoHeadlessHost,
  type PoHeadlessHostService,
  type PoHeadlessResource,
  type PoHeadlessSelection,
} from '@agimon-ai/po-core/headless';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { PoConfinedWriteService } from '@agimon-ai/po-core/platform';
import {
  createHostServicesRegistry,
  PO_HOST_SERVICES_CONTRACT,
  PoServerScope,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, References, Tracer } from 'effect';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { SCAFFOLD_REGISTRY_CONTRACT } from '../../../src/schemas/contracts';

type Members = Record<string, (input?: unknown) => Promise<unknown>>;

it('serves one registry from the host, the Settings APIs at host and workspace, and authoring only in Help mode', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'po-scaffold-scopes-'));
  const home = path.join(directory, 'home');
  const repo = path.join(directory, 'repo');
  await mkdir(repo, { recursive: true });
  const nodePlatform = createNodePlatform({ homeDirectory: home });
  const confinedWrite: PoConfinedWriteService = {
    async write(targetRoot, relativePath, content) {
      await createArtifactText(nodePlatform.path, targetRoot, relativePath, content, nodePlatform.artifactFiles, {
        mode: 0o644,
        dirMode: 0o755,
        createRoot: false,
      });
    },
  };
  const apis: { scope: string; api: PoApi }[] = [];
  const host = (scope: 'host' | 'workspace' | 'session') =>
    ({
      scope,
      context: { cwd: repo, workspaceRoot: repo, homeDirectory: home, environment: {}, sessionId: 'test-session' },
      registerApi: (api: PoApi) => {
        apis.push({ scope, api });
        return { mounted: true, dispose: () => undefined };
      },
      registerChannel: () => ({ mounted: true, dispose: () => undefined }),
      registerMethod: () => ({ mounted: true, dispose: () => undefined }),
      mounted: () => [],
      mountedChannels: () => [],
    }) as unknown as PoServerHostService;
  // Each level publishes po/fs and po/confined-write from the platform it serves.
  const logs = vi.fn();
  const platform = {
    ...nodePlatform,
    confinedWrite,
    telemetry: {
      minimumLogLevel: 'debug' as const,
      logger: Logger.make(({ message, fiber }) => logs(message, fiber.getRef(References.CurrentLogAnnotations))),
      tracer: Tracer.nativeTracer,
      endpointSource: 'none' as const,
      flush: async () => undefined,
    },
  };
  /** A session agent: the scope hands each package an owner view of it. */
  const agentHost = (agent: Record<string, unknown>) => {
    const view = { ...agent, forOwner: () => view } as unknown as PoHeadlessHostService;
    return view;
  };

  const root = await PoServerScope.open('host');
  try {
    const globalHost = host('host');
    const registry = createHostServicesRegistry({
      identify: (owner) => owner.scope,
      rank: (owner) => (owner === 'host' ? 0 : 1),
      open: async () => ({
        scope: root.service(),
        host: globalHost,
        provide: (contract, value) => root.bind(contract, value),
        dispose: async () => undefined,
      }),
      onNotice: (message) => {
        throw new Error(message);
      },
    });
    await root.serve({ host: globalHost, platform });
    await root.bind(PO_HOST_SERVICES_CONTRACT, registry);
    await root.install([serverPlugin]);
    const workspace = await PoServerScope.open('workspace', root);
    await workspace.serve({ host: host('workspace'), platform });
    await workspace.install([serverPlugin]);
    await registry.reconcile();
    expect(registry.owner('@agimon-ai/po-scaffold')).toBe('host');

    // Another package contributes a set through the host-owned service.
    const scaffolds = root.resolve(SCAFFOLD_REGISTRY_CONTRACT)!;
    expect(scaffolds).toBeDefined();
    expect(workspace.resolve(SCAFFOLD_REGISTRY_CONTRACT)).toBe(scaffolds);
    scaffolds.register(
      {
        id: 'notes',
        label: 'Notes',
        description: 'Plain notes',
        readTemplate: async (file) =>
          file === 'scaffold.yaml'
            ? 'boilerplate:\n  - name: note\n    folder: notes\n    includes: [note.md]\nfeatures: []\n'
            : file === 'note.md'
              ? '# Note\n'
              : '',
      },
      '@acme/po-notes',
    );

    const session = await PoServerScope.open('session', workspace);
    const namespaces: PoCodemodeNamespace[] = [];
    const disposed: string[] = [];
    const resources: PoHeadlessResource[] = [];
    let selection: PoHeadlessSelection = { state: {} } as PoHeadlessSelection;
    let onSelection: ((next: PoHeadlessSelection) => void) | undefined;
    await session.serve({ host: host('session'), platform });
    await session.bind(PO_CODEMODE_CONTRACT, {
      register: (_source: string, namespace: PoCodemodeNamespace) => {
        namespaces.push(namespace);
        return { dispose: () => disposed.push(namespace.name) };
      },
    } as unknown as PoCodemodeService);
    await session.bind(
      PoHeadlessHost,
      agentHost({
        context: {
          sessionId: 'test-session',
          environment: {},
          get selection() {
            return selection;
          },
        },
        assertActive: () => undefined,
        subscribeSelection: (listener: (next: PoHeadlessSelection) => void) => {
          onSelection = listener;
          return () => {
            onSelection = undefined;
          };
        },
        registerResource: (resource: PoHeadlessResource) => {
          resources.push(resource);
          return { dispose: vi.fn() };
        },
      }),
    );
    await session.install([serverPlugin]);

    // scaffoldAuthor registers once with a declarative Help condition; the registry keeps it off outside Help.
    await vi.waitFor(() =>
      expect(namespaces.map((namespace) => namespace.name)).toEqual(['scaffold', 'scaffoldAuthor']),
    );
    expect(namespaces.find((namespace) => namespace.name === 'scaffoldAuthor')).toMatchObject({
      when: { state: { mode: 'help' } },
      access: { caller: 'main' },
    });
    expect(resources.map((resource) => resource.name).sort()).toEqual([
      'codemode-how-to-scaffold',
      'codemode-how-to-scaffold-author',
    ]);
    expect(resources.find((resource) => resource.name === 'codemode-how-to-scaffold-author')?.when).toBeDefined();

    const signal = new AbortController().signal;
    const bind = (name: string) =>
      namespaces
        .find((namespace) => namespace.name === name)!
        .bind({ sessionId: 'test-session', signal, onDispose: vi.fn() }) as Members;
    const scaffold = bind('scaffold');
    const sets = (await scaffold.list!()) as { id: string; origin: string }[];
    expect(sets.map(({ id, origin }) => `${origin}:${id}`)).toEqual([
      'builtin:po-extension',
      'builtin:documents',
      'plugin:notes',
    ]);
    await expect(scaffold.create!({ set: 'notes', boilerplate: 'note', variables: {} })).resolves.toMatchObject({
      createdFiles: ['notes/note.md'],
    });
    expect(await readFile(path.join(repo, 'notes/note.md'), 'utf8')).toBe('# Note\n');

    // Toggling Help never registers scaffoldAuthor again; its members work only while Help is on.
    selection = { state: { mode: ['help'] } } as unknown as PoHeadlessSelection;
    onSelection?.(selection);
    expect(namespaces.map((namespace) => namespace.name)).toEqual(['scaffold', 'scaffoldAuthor']);
    const authorNamespace = namespaces.find((namespace) => namespace.name === 'scaffoldAuthor')!;
    const author = bind('scaffoldAuthor');
    const meetingDraft = {
      scope: 'workspace' as const,
      id: 'meeting',
      label: 'Meeting',
      description: 'One meeting',
      files: {
        'scaffold.yaml': 'boilerplate:\n  - name: meeting\n    includes: [agenda.md]\n',
        'agenda.md': '# Agenda\n',
      },
    };
    const [resolvedMeeting] = await authorNamespace.approval!.save!.resolve!([meetingDraft]);
    await author.save!(resolvedMeeting);
    expect(await readFile(path.join(repo, '.po/scaffolds/meeting/agenda.md'), 'utf8')).toBe('# Agenda\n');
    selection = { state: {} } as PoHeadlessSelection;
    onSelection?.(selection);
    expect(disposed).toEqual([]);
    await expect(author.list!()).rejects.toThrow('Help mode');

    // Settings: the host page writes host settings; the repository panel overrides it for this repository.
    const start = (scope: string, context: Partial<PoApiContext>) =>
      apis
        .find((entry) => entry.scope === scope && entry.api.basePath === 'scaffolds')!
        .api.start(context as PoApiContext);
    const hostApi = start('host', { scope: 'host' } as Partial<PoApiContext>);
    const off = await hostApi.fetch(
      new Request('http://po/sets/enabled', {
        method: 'PUT',
        body: JSON.stringify({ id: 'po-extension', enabled: false }),
      }),
    );
    expect(((await off.json()) as { scope: string }).scope).toBe('host');
    expect(JSON.parse(await readFile(path.join(home, '.po/scaffolds/settings.json'), 'utf8'))).toEqual({
      disabled: ['po-extension'],
      enabled: [],
    });
    expect(((await scaffold.list!()) as { id: string }[]).map(({ id }) => id)).toEqual([
      'documents',
      'notes',
      'meeting',
    ]);
    const workspaceApi = start('workspace', { scope: 'workspace', workspaceRoot: repo } as Partial<PoApiContext>);
    const listed = (await (await workspaceApi.fetch(new Request('http://po/sets'))).json()) as {
      scope: string;
      sets: { id: string; enabled: boolean }[];
    };
    expect(listed.scope).toBe('workspace');
    expect(logs.mock.calls).toEqual(Array.from({ length: 2 }, () => [['po_scaffold.request_finished'], {}]));
    expect(listed.sets.find((set) => set.id === 'po-extension')?.enabled).toBe(false);
    await workspaceApi.fetch(
      new Request('http://po/sets/enabled', {
        method: 'PUT',
        body: JSON.stringify({ id: 'po-extension', enabled: true }),
      }),
    );
    expect(((await scaffold.list!()) as { id: string }[]).map(({ id }) => id)).toEqual([
      'po-extension',
      'documents',
      'notes',
      'meeting',
    ]);

    // Without a checkout the namespace still mounts: artifacts land, workspace targets refuse.
    const artifacts = path.join(directory, 'artifacts', 'bare');
    const bare = await PoServerScope.open('session', workspace);
    const bareNamespaces: PoCodemodeNamespace[] = [];
    await bare.serve({
      host: {
        ...host('session'),
        context: { homeDirectory: home, environment: { PO_SESSION_ARTIFACT_DIR: artifacts }, sessionId: 'bare' },
      } as unknown as PoServerHostService,
      platform: createNodePlatform({ homeDirectory: home }),
    });
    await bare.bind(PO_CODEMODE_CONTRACT, {
      register: (_source: string, namespace: PoCodemodeNamespace) => {
        bareNamespaces.push(namespace);
        return { dispose: () => undefined };
      },
    } as unknown as PoCodemodeService);
    await bare.bind(
      PoHeadlessHost,
      agentHost({
        context: { sessionId: 'bare', environment: {}, selection: { state: {} } },
        assertActive: () => undefined,
        subscribeSelection: () => () => undefined,
        registerResource: () => ({ dispose: vi.fn() }),
      }),
    );
    await bare.install([serverPlugin]);
    await vi.waitFor(() =>
      expect(bareNamespaces.map((namespace) => namespace.name)).toEqual(['scaffold', 'scaffoldAuthor']),
    );
    const bareScaffold = bareNamespaces[0]!.bind({ sessionId: 'bare', signal, onDispose: vi.fn() }) as Members;
    const note = { set: 'notes', boilerplate: 'note', variables: {} };
    await expect(bareScaffold.create!({ ...note, destination: 'artifact' })).resolves.toMatchObject({
      createdFiles: ['artifact:notes/note.md'],
    });
    expect(await readFile(path.join(artifacts, 'notes/note.md'), 'utf8')).toBe('# Note\n');
    await expect(bareScaffold.create!(note)).rejects.toThrow("Use destination: 'artifact'");

    // The bundled documents set: preview writes nothing, create lands each section in order.
    const report = {
      set: 'documents',
      boilerplate: 'report',
      destination: 'artifact',
      variables: { title: 'Q3 Drop-off', question: 'Why did completion fall?' },
    };
    await expect(bareScaffold.preview!(report)).resolves.toMatchObject({
      files: ['artifact:documents/q3-drop-off.md'],
      existingFiles: [],
    });
    await expect(bareScaffold.create!(report)).resolves.toMatchObject({
      createdFiles: ['artifact:documents/q3-drop-off.md'],
    });
    const decision = { set: 'documents', boilerplate: 'decision-record', destination: 'artifact' };
    await expect(bareScaffold.preview!({ ...decision, variables: { title: 'Use SQLite' } })).resolves.toMatchObject({
      files: ['artifact:documents/use-sqlite.md'],
    });
    await bareScaffold.create!({ ...decision, variables: { title: 'Use SQLite' } });
    const headings = async (file: string) =>
      (await readFile(path.join(artifacts, 'documents', file), 'utf8'))
        .split('\n')
        .filter((line) => line.startsWith('#'));
    expect(await headings('q3-drop-off.md')).toEqual([
      '# Q3 Drop-off',
      '## Summary',
      '## Findings',
      '## Recommendations',
      '## Method',
      '## Open questions',
    ]);
    expect(await headings('use-sqlite.md')).toEqual([
      '# Use SQLite',
      '## Context',
      '## Options',
      '## Decision',
      '## Consequences',
    ]);
    expect(await readFile(path.join(artifacts, 'documents/use-sqlite.md'), 'utf8')).toContain('**Status:** proposed');
    await bare.dispose();
    await session.dispose();
    expect(disposed).toEqual(['scaffoldAuthor', 'scaffold']);
  } finally {
    await root.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
