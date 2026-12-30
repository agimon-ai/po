import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PO_CONTEXT_ENTRY_TYPE, projectContext } from '@agimon-ai/po-core/contextProjection';
import {
  createHistoryOwnership,
  createNodePlatform,
  DURABLE_BACKGROUND_CONTEXT as context,
  openSqliteSessionStorage,
} from '@agimon-ai/po-host-node';
import { DurableNavigationDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { readResumeMetadata, readSavedSelection } from '@agimon-ai/po-session/history';
import { describe, expect, it } from 'vitest';

import {
  applyDormantSelectionChanges,
  buildDormantRecoveryBlockers,
  persistDormantSelection,
} from '../../src/builders/server/dormantRecovery';
import { DormantRecoveryError } from '../../src/dataTypes/dormantRecoveryErrors';

const CATALOG = {
  profiles: ['alpha', 'beta'],
  presets: ['default', 'minimal'],
  domains: ['eng', 'ops'],
};

describe('dormantRecovery', () => {
  it('reports deleted profile, preset, and domain blockers without flagging explicit null profile', () => {
    expect(
      buildDormantRecoveryBlockers(
        {
          preset: 'removed-preset',
          domains: ['eng', 'removed-domain'],
          profile: 'deleted',
          requestedProfile: 'deleted',
        },
        CATALOG,
      ),
    ).toEqual({
      blockers: [
        { kind: 'profile', missing: 'deleted', choices: ['alpha', 'beta'], allowNone: true },
        { kind: 'preset', missing: 'removed-preset', choices: ['default', 'minimal'], allowNone: false },
        { kind: 'domain', missing: 'removed-domain', choices: ['eng', 'ops'], allowNone: true },
      ],
    });

    expect(
      buildDormantRecoveryBlockers(
        {
          preset: 'default',
          domains: ['eng'],
          requestedProfile: null,
        },
        CATALOG,
      ),
    ).toEqual({ blockers: [] });
  });

  it('excludes a stale same-name profile when its owner identity changed', () => {
    expect(
      buildDormantRecoveryBlockers(
        {
          preset: 'default',
          domains: ['eng'],
          profile: 'alpha',
          requestedProfile: 'alpha',
        },
        CATALOG,
        'alpha',
      ),
    ).toEqual({
      blockers: [{ kind: 'profile', missing: 'alpha', choices: ['beta'], allowNone: true }],
    });
  });

  it('clears both saved and requested profile on explicit null without falling back to default', () => {
    const result = applyDormantSelectionChanges(
      {
        preset: 'default',
        domains: ['eng'],
        profile: 'deleted',
        requestedProfile: 'deleted',
        state: { modes: ['plan'] },
      },
      [{ kind: 'profile', missing: 'deleted', replacement: null }],
      CATALOG,
    );
    expect(result.profileChanged).toBe(true);
    expect(result.selection.profile).toBeUndefined();
    expect('profile' in result.selection).toBe(false);
    expect(result.selection.requestedProfile).toBeNull();
    expect(result.selection.state).toEqual({ modes: ['plan'] });
  });

  it('replaces deleted profile with a named profile and clears old saved profile', () => {
    const result = applyDormantSelectionChanges(
      {
        preset: 'default',
        domains: ['eng'],
        profile: 'deleted',
        requestedProfile: 'deleted',
      },
      [{ kind: 'profile', missing: 'deleted', replacement: 'beta' }],
      CATALOG,
    );
    expect(result.profileChanged).toBe(true);
    expect(result.selection.profile).toBeUndefined();
    expect(result.selection.requestedProfile).toBe('beta');
  });

  it('rejects empty, stale, non-missing, partial, duplicate, invalid, and unsupported replacements', () => {
    const current = {
      preset: 'default',
      domains: ['eng'],
      profile: 'deleted',
      requestedProfile: 'deleted',
    };
    expect(() => applyDormantSelectionChanges(current, [], CATALOG)).toThrowError(
      expect.objectContaining({ status: 400 }),
    );
    expect(() =>
      applyDormantSelectionChanges(current, [{ kind: 'profile', missing: 'other', replacement: null }], CATALOG),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    expect(() =>
      applyDormantSelectionChanges(current, [{ kind: 'preset', missing: 'default', replacement: 'minimal' }], CATALOG),
    ).toThrowError(expect.objectContaining({ status: 409 }));
    expect(() =>
      applyDormantSelectionChanges(current, [{ kind: 'profile', missing: 'deleted', replacement: 'missing' }], CATALOG),
    ).toThrowError(expect.objectContaining({ status: 422 }));
    expect(() =>
      applyDormantSelectionChanges(
        current,
        [
          { kind: 'profile', missing: 'deleted', replacement: null },
          { kind: 'profile', missing: 'deleted', replacement: 'alpha' },
        ],
        CATALOG,
      ),
    ).toThrowError(expect.objectContaining({ status: 400 }));
    expect(() =>
      applyDormantSelectionChanges(current, [{ kind: 'model', missing: 'old-model', replacement: null }], CATALOG),
    ).toThrowError(expect.objectContaining({ status: 422 }));

    // Partial changes must be rejected when multiple blockers exist.
    expect(() =>
      applyDormantSelectionChanges(
        {
          preset: 'removed-preset',
          domains: ['eng'],
          profile: 'deleted',
          requestedProfile: 'deleted',
        },
        [{ kind: 'profile', missing: 'deleted', replacement: null }],
        CATALOG,
      ),
    ).toThrowError(expect.objectContaining({ status: 409 }));

    // Non-nullable preset blocker cannot be cleared to null.
    expect(() =>
      applyDormantSelectionChanges(
        {
          preset: 'removed-preset',
          domains: ['eng'],
          requestedProfile: null,
        },
        [{ kind: 'preset', missing: 'removed-preset', replacement: null }],
        CATALOG,
      ),
    ).toThrowError(expect.objectContaining({ status: 422 }));

    // Stale same-name profile cannot replace itself.
    expect(() =>
      applyDormantSelectionChanges(
        {
          preset: 'default',
          domains: ['eng'],
          profile: 'alpha',
          requestedProfile: 'alpha',
        },
        [{ kind: 'profile', missing: 'alpha', replacement: 'alpha' }],
        CATALOG,
        'alpha',
      ),
    ).toThrowError(expect.objectContaining({ status: 422 }));
  });

  it('round-trips persistent profile clear and named replacement through durable SQLite context snapshots', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-recovery-'));
    try {
      const sessionId = 'dormant-recovery-s1';
      const opened = await openSqliteSessionStorage(
        { sessionsRoot: directory, sessionId, historyOwnership: createHistoryOwnership() },
        context,
      );
      try {
        await opened.session.commit(async (tx) => {
          const metadata = await tx.doc(SessionMetadataDoc);
          metadata.workspaceRoot = directory;
          metadata.execution = JSON.stringify({
            cwd: directory,
            repoRoot: directory,
            groupingRoot: directory,
            workspaceId: 'w',
          });
          const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } });
          (await tx.doc(DurableNavigationDoc)).activeConversationId = conversation.id;
          const snapshot = projectContext({
            revision: 1,
            preset: 'default',
            profile: 'deleted-profile',
            requestedProfile: 'deleted-profile',
            domains: ['eng'],
            state: { modes: ['plan'] },
            groups: [],
            sources: [],
            skills: [],
            attribution: {},
            countTokens: () => 0,
          });
          await tx.appendEntry(conversation.id, {
            kind: PO_CONTEXT_ENTRY_TYPE,
            data: JSON.parse(JSON.stringify(snapshot)),
          });
        }, context);
      } finally {
        await opened.session.close(context);
        await opened.historyLease.release();
      }

      const platform = createNodePlatform({ sessionsRoot: directory, historyOwnership: createHistoryOwnership() });
      const initial = await readSavedSelection(platform.sessions, sessionId);
      expect(initial?.profile).toBe('deleted-profile');
      expect(initial?.requestedProfile).toBe('deleted-profile');

      // Named replacement round-trip
      const replaced = await persistDormantSelection(
        platform.sessions,
        sessionId,
        [{ kind: 'profile', missing: 'deleted-profile', replacement: 'beta' }],
        CATALOG,
      );
      expect(replaced.profileChanged).toBe(true);
      const afterReplace = await readSavedSelection(platform.sessions, sessionId);
      expect(afterReplace?.profile).toBeUndefined();
      expect(afterReplace?.requestedProfile).toBe('beta');
      expect(afterReplace?.profile ?? afterReplace?.requestedProfile).toBe('beta');
      expect(afterReplace?.state).toEqual({ modes: ['plan'] });

      // Stale guard rejects re-applying against the old deleted profile name
      await expect(
        persistDormantSelection(
          platform.sessions,
          sessionId,
          [{ kind: 'profile', missing: 'deleted-profile', replacement: null }],
          CATALOG,
        ),
      ).rejects.toBeInstanceOf(DormantRecoveryError);

      // Simulate a stale same-name owner mismatch on 'beta' and clear to explicit null
      await persistDormantSelection(
        platform.sessions,
        sessionId,
        [{ kind: 'profile', missing: 'beta', replacement: null }],
        CATALOG,
        'beta',
      );
      const afterNull = await readResumeMetadata(platform.sessions, sessionId, path);
      expect(afterNull.selection?.profile).toBeUndefined();
      expect(afterNull.selection?.requestedProfile).toBeNull();
      expect(afterNull.selection?.profile ?? afterNull.selection?.requestedProfile).toBeNull();
      expect(afterNull.selection?.preset).toBe('default');
      expect(afterNull.selection?.domains).toEqual(['eng']);
      expect(afterNull.selection?.state).toEqual({ modes: ['plan'] });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
