// @scaffold-generated
import { access, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { PO_PACKAGE_RESOURCE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKFLOW_ADMISSIONS_CONTRACT, PO_WORKFLOW_RUNS_CONTRACT } from '@agimon-ai/po-core/workflow';
import { nodePackageResource } from '@agimon-ai/po-host-node/packageResource';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  createGitSession,
  type GitSessionInput,
} from '../../src/extensions/workspaces/sessions/(backend)/_lib/gitSession';
import poUseGit from '../../src/extensions/workspaces/sessions/(backend)/resource/poUseGit.server';
import root from '../../src/extensions/workspaces/sessions/(backend)/root.server';

interface PackageManifest {
  name: string;
  private?: boolean;
  type?: string;
  files?: string[];
  keywords?: string[];
  exports?: Record<string, unknown>;
  publishConfig?: { access?: string };
  peerDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  pi?: { extensions?: string[] };
  poServer?: { entry?: string; dist?: string; scopes?: string[] };
}

const packageDirectory = fileURLToPath(new URL('../..', import.meta.url));
const PROMPT_SUPPORT_DIRECTORIES = new Set(['agents', 'assets', 'references', 'scripts']);

async function readManifest(): Promise<PackageManifest> {
  return JSON.parse(await readFile(path.join(packageDirectory, 'package.json'), 'utf8')) as PackageManifest;
}

function conditions(value: unknown): string[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.keys(value);
}

function localMarkdownReferences(markdown: string): string[] {
  return [...markdown.matchAll(/\[[^\]]+\]\(([^)#]+)(?:#[^)]+)?\)/gu)]
    .map((match) => match[1])
    .filter((reference): reference is string => Boolean(reference) && !/^[a-z][a-z0-9+.-]*:/iu.test(reference));
}

function isPublished(files: readonly string[], relativePath: string): boolean {
  return files.some((entry) => {
    const normalizedEntry = entry.replace(/\/+$/u, '');
    return relativePath === normalizedEntry || relativePath.startsWith(`${normalizedEntry}/`);
  });
}

function frontmatterField(markdown: string, field: string): string | undefined {
  const frontmatter = /^---\r?\n(?<body>[\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown)?.groups?.body;
  if (!frontmatter) return undefined;
  const value = new RegExp(`^${field}:\\s*(.+)$`, 'mu').exec(frontmatter)?.[1]?.trim();
  if (!value) return undefined;
  const quoted = /^(?<quote>['"])(?<content>.*)\k<quote>$/u.exec(value);
  return quoted?.groups?.content ?? value;
}

describe('po-git package contract', () => {
  it('keeps Git guidance lazy-loaded without injecting the package index into Help', async () => {
    const session = await createGitSession({
      signal: new AbortController().signal,
      scope: {
        resolve: (contract: unknown) => (contract === PO_PACKAGE_RESOURCE_CONTRACT ? nodePackageResource : undefined),
        follow: () => () => undefined,
        provide: async () => async () => undefined,
      },
      host: { context: { sessionId: 'help-index-test', directEvents: { subscribe: () => () => undefined } } },
    } as unknown as GitSessionInput);
    try {
      expect(session.resources.map(({ name, kind }) => ({ name, kind }))).toEqual([
        { name: 'codemode-how-to-git', kind: 'skill' },
      ]);
      const skill = await Effect.runPromise(Effect.provideService(poUseGit.make, root.tag, session));
      expect(skill).toBe(session.resources[0]);
      expect(await skill.read({} as PoHeadlessExecutionContext)).toContain('name: codemode-how-to-git');
    } finally {
      await session.dispose();
    }
  });

  it('is a public ESM package with an explicit publish allowlist', async () => {
    const manifest = await readManifest();

    expect(manifest.name).toBe('@agimon-ai/po-git');
    expect(manifest.private).toBeUndefined();
    expect(manifest.type).toBe('module');
    expect(manifest.publishConfig).toEqual({ access: 'public' });
    expect(manifest.files).toEqual(
      expect.arrayContaining(['dist', 'src/prompts', 'llms.txt', 'README.md', 'package.json']),
    );
    expect(manifest.files).not.toContain('src/web');
    expect(manifest.files).not.toContain('src/extensions/web.ts');
    const keywords = manifest.keywords ?? [];
    expect(keywords).toEqual(
      expect.arrayContaining([
        'coding-agent',
        'po',
        'pi-coding-agent',
        'pi-extension',
        'pi-package',
        'typescript',
        'git-worktree',
      ]),
    );
    expect(new Set(keywords).size).toBe(keywords.length);
    expect(keywords).toEqual(keywords.map((keyword) => keyword.toLowerCase()));
  });

  it('keeps closed ESM, CJS, and declaration exports without a Pi entry', async () => {
    const manifest = await readManifest();
    const exportsMap = manifest.exports ?? {};

    expect(Object.keys(exportsMap)).toEqual([
      '.',
      './apiContracts',
      './extensions/native',
      './extensions/server',
      './extensions/web',
      './locales/vi.json',
      './locales/zh-CN.json',
      './package.json',
    ]);
    expect(Object.keys(exportsMap)).not.toContain('./*');
    expect(conditions(exportsMap['.'])).toEqual(['types', 'import', 'require']);
    expect(conditions(exportsMap['./extensions/server'])).toEqual(['types', 'import', 'require']);
    expect(manifest).not.toHaveProperty('pi');
    expect(manifest.poServer).toEqual({
      brain: {
        version: 1,
        provides: {
          workspace: [
            {
              name: 'po/git-engine',
              description:
                'Checkout engine for worktrees: lists sparse profiles and creates, expands, reapplies and installs checkouts through Git, Rift or Sparo.',
            },
          ],
        },
      },
      // Written by po-build generate from the routed contract files and root injects.
      provides: { workspace: ['po/git-engine'] },
      injects: {
        host: ['po/fs', 'po/host-process', 'po/host-runtime'],
        workspace: ['po/fs', 'po/host-process', 'po/host-runtime'],
        session: ['po/fs', 'po/host-process', 'po/host-runtime', 'po/headless-host', 'po/package-resource'],
      },
      contracts: { entry: './src/exports/apiContracts.ts', dist: './dist/apiContracts.mjs' },
      entry: './generated/server.ts',
      dist: './dist/extensions/server.mjs',
      scopes: ['host', 'workspace', 'session'],
    });
  });

  it('ships an H1-led Help index and every linked package resource', async () => {
    const manifest = await readManifest();
    const files = manifest.files ?? [];
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');

    expect(index).toMatch(/^#\s+\S+/u);
    for (const reference of localMarkdownReferences(index)) {
      const relativePath = reference.replace(/^\.\//u, '');
      expect(isPublished(files, relativePath), relativePath).toBe(true);
      await expect(access(path.resolve(packageDirectory, relativePath)), relativePath).resolves.toBeUndefined();
    }
  });

  it('ships well-formed package Help prompts and indexes every prompt', async () => {
    const manifest = await readManifest();
    const files = manifest.files ?? [];
    const promptRoot = path.join(packageDirectory, 'src/prompts');
    const index = await readFile(path.join(packageDirectory, 'llms.txt'), 'utf8');
    const references = new Set(localMarkdownReferences(index).map((reference) => reference.replace(/^\.\//u, '')));
    const promptDirectories = await readdir(promptRoot, { withFileTypes: true });

    expect(files.filter((entry) => entry === 'src/prompts')).toHaveLength(1);
    expect(promptDirectories.length).toBeGreaterThan(0);

    for (const promptDirectory of promptDirectories) {
      expect(promptDirectory.isDirectory(), promptDirectory.name).toBe(true);
      expect(promptDirectory.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u);

      const promptPath = path.join(promptRoot, promptDirectory.name);
      const entries = await readdir(promptPath, { withFileTypes: true });
      const skillFiles = entries.filter((entry) => entry.isFile() && entry.name === 'SKILL.md');
      expect(skillFiles, promptDirectory.name).toHaveLength(1);

      for (const entry of entries.filter((candidate) => candidate.name !== 'SKILL.md')) {
        expect(entry.isDirectory(), `${promptDirectory.name}/${entry.name}`).toBe(true);
        expect(PROMPT_SUPPORT_DIRECTORIES.has(entry.name), `${promptDirectory.name}/${entry.name}`).toBe(true);
      }

      const skill = await readFile(path.join(promptPath, 'SKILL.md'), 'utf8');
      expect(frontmatterField(skill, 'name')).toBe(promptDirectory.name);
      expect(frontmatterField(skill, 'description')?.trim().length ?? 0).toBeGreaterThan(0);
      expect(references).toContain(`src/prompts/${promptDirectory.name}/SKILL.md`);
    }
  });

  it('pins matching Pi peer and development versions', async () => {
    const manifest = await readManifest();

    expect(manifest.peerDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
    expect(manifest.devDependencies?.['@earendil-works/pi-coding-agent']).toBe('1.10.0');
  });
});

it('acquires one fenced context per session for operations and workflows', async () => {
  const contexts: string[] = [];
  for (const sessionId of ['first', 'second']) {
    const session = await createGitSession({
      signal: new AbortController().signal,
      scope: {
        resolve: () => undefined,
        follow: () => () => undefined,
        provide: async () => async () => undefined,
      },
      host: {
        scope: 'session',
        get context() {
          contexts.push(sessionId);
          return {
            sessionId,
            cwd: '/repo',
            environment: { HOME: '/home/' + sessionId },
            directEvents: { subscribe: () => () => undefined },
          };
        },
      },
    } as unknown as GitSessionInput);
    await session.dispose();
  }
  expect(contexts).toEqual(['first', 'second']);
});
it('reconciles once per visible workflow pair, including replacement and rollback', async () => {
  const reconcile = vi.fn(async (): Promise<void> => {});
  let rejectPending: (error: Error) => void = () => undefined;
  const pending = new Promise<void>((_resolve, reject) => {
    rejectPending = reject;
  });
  const onNotice = vi.fn();
  const current = new Map<unknown, object>();
  const followers = new Map<unknown, (value: object) => () => void>();
  const session = await createGitSession({
    signal: new AbortController().signal,
    scope: {
      resolve: (key: unknown) => current.get(key),
      follow: (key: unknown, bind: (value: object) => () => void) => {
        followers.set(key, bind);
        return () => followers.delete(key);
      },
      provide: async (_key: unknown, value: { reconcile: typeof reconcile }) => {
        value.reconcile = reconcile;
        return async () => undefined;
      },
    },
    host: {
      context: {
        sessionId: 'workflow-pair',
        onNotice,
        cwd: '/repo',
        homeDirectory: '/home',
        directEvents: { subscribe: () => () => undefined },
      },
    },
  } as unknown as GitSessionInput);
  try {
    const admissions = PO_WORKFLOW_ADMISSIONS_CONTRACT;
    const runs = PO_WORKFLOW_RUNS_CONTRACT;
    const attach = (key: unknown) => followers.get(key)!(current.get(key)!);
    current.set(admissions, {}).set(runs, {});
    const releaseAdmissions = attach(admissions);
    const releaseRuns = attach(runs);
    expect(reconcile).toHaveBeenCalledOnce();
    current.set(admissions, {}).set(runs, {});
    releaseRuns();
    attach(runs);
    expect(reconcile).toHaveBeenCalledOnce();
    releaseAdmissions();
    const detach = attach(admissions);
    expect(reconcile).toHaveBeenCalledTimes(2);
    releaseRuns(); // late old finalizer must not detach the new provider
    detach();
    reconcile.mockReturnValueOnce(pending);
    attach(admissions); // same service object in a fresh binding
    expect(reconcile).toHaveBeenCalledTimes(3);
  } finally {
    await session.dispose();
  }
  rejectPending(new Error('late reconciliation failure'));
  await Promise.resolve();
  expect(onNotice).not.toHaveBeenCalled();
  expect(followers.size).toBe(0);
});
it.each([
  ['Host activation ended.', 0],
  ['notice failed', 1],
])('handles a late reconciliation failure when the notice throws "%s"', async (message, rejections) => {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  const onNotice = vi.fn(() => {
    throw new Error(message);
  });
  const current = new Map<unknown, object>([
    [PO_WORKFLOW_ADMISSIONS_CONTRACT, {}],
    [PO_WORKFLOW_RUNS_CONTRACT, {}],
  ]);
  const session = await createGitSession({
    signal: new AbortController().signal,
    scope: {
      resolve: (key: unknown) => current.get(key),
      follow: (key: unknown, bind: (value: object) => () => void) => {
        const value = current.get(key);
        return value ? bind(value) : () => undefined;
      },
      provide: async (_key: unknown, value: { reconcile: () => Promise<void> }) => {
        value.reconcile = () => Promise.reject(new Error('late reconciliation failure'));
        return async () => undefined;
      },
    },
    host: {
      context: {
        sessionId: 'draining',
        onNotice,
        cwd: '/repo',
        homeDirectory: '/home',
        directEvents: { subscribe: () => () => undefined },
      },
    },
  } as unknown as GitSessionInput);
  try {
    await new Promise((resolve) => setImmediate(resolve));
    expect(onNotice).toHaveBeenCalledOnce();
    expect(unhandled).toHaveBeenCalledTimes(rejections);
  } finally {
    process.off('unhandledRejection', unhandled);
    await session.dispose();
  }
});
it('releases subscriptions after failed session acquisition', async () => {
  const closeInbox = vi.fn();
  const stopRunner = vi.fn();
  const failure = new Error('failed to provide workflows');
  await expect(
    createGitSession({
      signal: new AbortController().signal,
      scope: {
        resolve: () => undefined,
        follow: () => stopRunner,
        provide: async () => {
          throw failure;
        },
      },
      host: {
        context: {
          sessionId: 'failed',
          cwd: '/repo',
          homeDirectory: '/home',
          directEvents: { subscribe: () => closeInbox },
        },
      },
    } as unknown as GitSessionInput),
  ).rejects.toBe(failure);
  expect(closeInbox).toHaveBeenCalledOnce();
  expect(stopRunner).toHaveBeenCalledOnce();
});
