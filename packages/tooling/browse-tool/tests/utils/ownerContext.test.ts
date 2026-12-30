import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { nodeAsyncContext } from '../../src/container/index';
import {
  assertPageOwnership,
  bindOwnerAsyncContext,
  browserOutputPath,
  isOwnedByOtherAgent,
  resolveBoundProfileName,
  resolveOwnerId,
  runWithOwner,
} from '../../src/utils/ownerContext';

bindOwnerAsyncContext(nodeAsyncContext());

it.each(['record', 'ephemeral'] as const)(
  'prohibits Live %s outputs including nested tmpdir fallback',
  async (retention) => {
    await runWithOwner(
      'live',
      async () => {
        await expect(browserOutputPath('image.png', path)).rejects.toThrow('live_browse_output_not_allowed');
        await expect(runWithOwner(undefined, () => browserOutputPath('snapshot.yaml', path))).rejects.toThrow(
          'live_browse_output_not_allowed',
        );
      },
      undefined,
      undefined,
      undefined,
      retention,
    );
  },
);

it('isolates concurrent session output and rejects filename traversal and unsafe roots', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'browse-output-')));
  try {
    const a = join(root, 'a');
    const b = join(root, 'b');
    await mkdir(a);
    await mkdir(b);
    const paths = await Promise.all([
      runWithOwner('a', () => browserOutputPath('image.png', path), undefined, a),
      runWithOwner('b', () => browserOutputPath('image.png', path), undefined, b),
    ]);
    expect(paths).toEqual([join(a, 'browser', 'image.png'), join(b, 'browser', 'image.png')]);
    await expect(runWithOwner('a', () => browserOutputPath('../escape', path), undefined, a)).rejects.toThrow(
      'filename',
    );
    expect(() => runWithOwner('a', () => {}, undefined, 'relative')).toThrow('absolute');
    expect(() => runWithOwner(undefined, () => {}, undefined, a)).toThrow('owner');
    await rm(join(a, 'browser'), { recursive: true });
    await symlink(b, join(a, 'browser'));
    await expect(runWithOwner('a', () => browserOutputPath('escape', path), undefined, a)).rejects.toThrow('Unsafe');
    expect(await browserOutputPath('standalone.txt', path)).toBe(join(tmpdir(), 'standalone.txt'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const IDENTITY_ENV = [
  'BROWSE_TOOL_OWNER',
  'AGENT_SESSION_ID',
  'PO_SESSION_ID',
  'PI_SESSION_ID',
  'BROWSE_TOOL_WORKFLOW_OWNER',
  'WORKFLOW_RUN_ID',
];

describe('resolveOwnerId precedence', () => {
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const name of IDENTITY_ENV) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });

  afterEach(() => {
    for (const name of IDENTITY_ENV) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
  });

  it('prefers an explicit owner over everything else', () => {
    process.env.BROWSE_TOOL_OWNER = 'from-env';
    process.env.AGENT_SESSION_ID = 'sess-1';

    expect(resolveOwnerId({ ownerId: 'explicit' })).toBe('explicit');
  });

  it('prefers BROWSE_TOOL_OWNER over the agent session', () => {
    process.env.BROWSE_TOOL_OWNER = 'from-env';
    process.env.AGENT_SESSION_ID = 'sess-1';

    expect(resolveOwnerId({ env: process.env })).toBe('from-env');
  });

  it('uses the agent session id ahead of the workflow run id', () => {
    process.env.AGENT_SESSION_ID = 'sess-1';
    process.env.WORKFLOW_RUN_ID = 'run-1';

    expect(resolveOwnerId({ env: process.env })).toBe('agent-sess-1');
  });

  it('isolates two agents in the same workflow run from each other', () => {
    process.env.WORKFLOW_RUN_ID = 'run-1';

    process.env.AGENT_SESSION_ID = 'sess-a';
    const first = resolveOwnerId({ env: process.env });
    process.env.AGENT_SESSION_ID = 'sess-b';
    const second = resolveOwnerId({ env: process.env });
    expect(first).not.toBe(second);
  });

  it('maps the Po session id below the agent session id', () => {
    process.env.PO_SESSION_ID = 'po-1';
    process.env.WORKFLOW_RUN_ID = 'run-1';
    expect(resolveOwnerId({ env: process.env })).toBe('po-po-1');

    process.env.AGENT_SESSION_ID = 'sess-1';
    expect(resolveOwnerId({ env: process.env })).toBe('agent-sess-1');
  });

  it('ignores the retired PI_SESSION_ID variable', () => {
    process.env.PI_SESSION_ID = 'po-1';
    process.env.WORKFLOW_RUN_ID = 'run-1';

    expect(resolveOwnerId({ env: process.env })).toBe('run-1');
  });

  it('falls back to the workflow run id when there is no agent session', () => {
    process.env.WORKFLOW_RUN_ID = 'run-1';

    expect(resolveOwnerId({ env: process.env })).toBe('run-1');
  });

  it('falls back to a workspace hash when nothing identifies the caller', () => {
    expect(resolveOwnerId({}, path)).toMatch(/^cli-[a-f0-9]{12}$/);
    expect(
      runWithOwner('win', () => 'ok', undefined, 'C:\\temp\\session', undefined, undefined, undefined, path.win32),
    ).toBe('ok');
    expect(() =>
      runWithOwner('posix', () => 'ok', undefined, 'C:\\temp\\session', undefined, undefined, undefined, path.posix),
    ).toThrow('absolute');
  });

  it('ignores a blank agent session id', () => {
    process.env.AGENT_SESSION_ID = '   ';
    process.env.WORKFLOW_RUN_ID = 'run-1';

    expect(resolveOwnerId({ env: process.env })).toBe('run-1');
  });
});

describe('page ownership', () => {
  it('refuses a page owned by a different agent', () => {
    runWithOwner('agent-a', () => {
      const page = { id: 'page-1', ownerId: 'agent-b' };

      expect(isOwnedByOtherAgent(page)).toBe(true);
      expect(() => assertPageOwnership(page, 'browser_click')).toThrow(/browser_click cannot use page "page-1"/);
    });
  });

  it('allows a page the caller owns', () => {
    runWithOwner('agent-a', () => {
      const page = { id: 'page-1', ownerId: 'agent-a' };

      expect(isOwnedByOtherAgent(page)).toBe(false);
      expect(() => assertPageOwnership(page, 'browser_click')).not.toThrow();
    });
  });

  it('allows an unowned page, keeping extension and websocket pages shared', () => {
    runWithOwner('agent-a', () => {
      const page = { id: 'page-1' };

      expect(isOwnedByOtherAgent(page)).toBe(false);
      expect(() => assertPageOwnership(page, 'browser_click')).not.toThrow();
    });
  });

  it('allows an unscoped caller, preserving direct HTTP behaviour', () => {
    const page = { id: 'page-1', ownerId: 'agent-b' };

    expect(isOwnedByOtherAgent(page)).toBe(false);
    expect(() => assertPageOwnership(page, 'browser_click')).not.toThrow();
  });

  it('refuses a page of another profile even when the owner matches', () => {
    runWithOwner(
      'agent-a',
      () => {
        const page = { id: 'page-1', ownerId: 'agent-a', profileName: 'work' };

        expect(isOwnedByOtherAgent(page)).toBe(true);
        expect(() => assertPageOwnership(page, 'browser_click')).toThrow(/belongs to profile "work".*bound to "home"/);
        expect(isOwnedByOtherAgent({ ...page, profileName: 'home' })).toBe(false);
        expect(isOwnedByOtherAgent({ id: 'page-2' })).toBe(false);
      },
      'home',
    );
  });
});

describe('resolveBoundProfileName', () => {
  it('prefers BROWSE_TOOL_PROFILE over PO_PROFILE', () => {
    expect(resolveBoundProfileName({ BROWSE_TOOL_PROFILE: 'a', PO_PROFILE: 'b' })).toBe('a');
    expect(resolveBoundProfileName({ PO_PROFILE: 'b' })).toBe('b');
    expect(resolveBoundProfileName({})).toBeUndefined();
  });

  it('rejects a name the profile store would refuse', () => {
    expect(() => resolveBoundProfileName({ PO_PROFILE: 'my profile' })).toThrow(/Set BROWSE_TOOL_PROFILE/);
  });
});

it('clears a nested owner explicitly and restores the outer context across async completion', async () => {
  const { getCurrentOwnerId, getCurrentProfileName } = await import('../../src/utils/ownerContext');
  await runWithOwner(
    'outer',
    async () => {
      const pending = runWithOwner(undefined, async () => {
        expect(getCurrentOwnerId()).toBeUndefined();
        expect(getCurrentProfileName()).toBeUndefined();
        await Promise.resolve();
        expect(getCurrentOwnerId()).toBeUndefined();
        return 'neutral';
      });
      expect(getCurrentOwnerId()).toBe('outer');
      expect(await pending).toBe('neutral');
      expect(getCurrentOwnerId()).toBe('outer');
      expect(getCurrentProfileName()).toBe('work');
    },
    'work',
  );
  expect(getCurrentOwnerId()).toBeUndefined();
});
