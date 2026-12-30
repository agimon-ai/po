import { describe, expect, it } from 'vitest';

import {
  beginDraftLoad,
  beginDraftSave,
  clearDraft,
  completeDraftLoad,
  completeDraftSave,
  createSpacePageDraftStore,
  discardDraft,
  editDraftText,
  failDraftLoad,
  failDraftSave,
  getSpaceDraft,
  hasAnyDirtySpaceDraft,
  hasLocalDraftChanges,
  isDraftOwnerCurrent,
  isSpaceDraftDirty,
  markDraftAccessState,
  rebaseDraftForKeepMine,
  reconcileListingRevision,
  reloadDraftFromRemote,
  seedCreatedDraft,
  spaceDraftKey,
  spaceRevisionKey,
  syncDraftOwner,
} from '../../src/extensions/(frontend)/_lib/spacePageDraft';
import { sha256HexSync } from '../../src/extensions/(frontend)/_lib/spaceSha256';

const SHA_A = sha256HexSync(new TextEncoder().encode('# Version A'));
const SHA_B = sha256HexSync(new TextEncoder().encode('# Version B'));
const SHA_C = sha256HexSync(new TextEncoder().encode('# Version C'));

describe('spacePageDraft store', () => {
  it('refuses update PUT without a valid 64-hex baseSha256 and drops delayed old-generation loads', () => {
    const store = createSpacePageDraftStore();
    const key = spaceDraftKey('host-1', 'personal', 'Plan.md');

    const load1 = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Plan.md', revision: 't1:11' });
    expect(beginDraftSave(store, key).ok).toBe(false);

    // Start a second load before load1 settles
    const load2 = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Plan.md', revision: 't2:11' });
    completeDraftLoad(store, key, load1.generation, { text: '# Version A', baseSha256: SHA_A, revision: 't1:11' });
    // Stale load1 must be ignored
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Plan.md')?.status).toBe('loading');

    // Same-size replacement between list and content read resolves cleanly with exact SHA_B
    completeDraftLoad(store, key, load2.generation, { text: '# Version B', baseSha256: SHA_B, revision: 't2:11' });
    const entry = getSpaceDraft(store.state, 'host-1', 'personal', 'Plan.md');
    expect(entry?.status).toBe('clean');
    expect(entry?.baseSha256).toBe(SHA_B);
    expect(entry?.text).toBe('# Version B');
  });

  it('handles Save-then-type race, poll echo suppression, 409 conflict, and 404 missing without losing draft', () => {
    const store = createSpacePageDraftStore();
    const key = spaceDraftKey('host-1', 'personal', 'Plan.md');

    const load = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Plan.md', revision: 't1:11' });
    completeDraftLoad(store, key, load.generation, { text: '# Version A', baseSha256: SHA_A, revision: 't1:11' });

    editDraftText(store, key, '# Version B');
    expect(hasAnyDirtySpaceDraft(store.state)).toBe(true);

    const save = beginDraftSave(store, key);
    expect(save.ok).toBe(true);
    if (!save.ok) return;

    // User types while save is in flight!
    editDraftText(store, key, '# Version C');

    const ack = completeDraftSave(store, key, save.generation, save.submittedVersion, {
      savedText: '# Version B',
      sha256: SHA_B,
      revision: 't2:11',
    });
    expect(ack.hasNewerEdits).toBe(true);

    const afterAck = getSpaceDraft(store.state, 'host-1', 'personal', 'Plan.md');
    expect(afterAck?.status).toBe('dirty');
    expect(afterAck?.text).toBe('# Version C');
    expect(afterAck?.baseSha256).toBe(SHA_B);

    // Poll echo of our own save revision t2:11 must NOT trigger conflict
    expect(reconcileListingRevision(store, key, 't2:11')).toBe('unchanged');

    // Remote edit t3:99 while dirty triggers conflict without clobbering '# Version C'
    expect(reconcileListingRevision(store, key, 't3:99')).toBe('conflict');
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Plan.md')?.text).toBe('# Version C');

    // Keep mine re-bases onto latest SHA without dropping '# Version C'
    rebaseDraftForKeepMine(store, key, { baseSha256: SHA_C, revision: 't3:99' });
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Plan.md')?.status).toBe('dirty');
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Plan.md')?.baseSha256).toBe(SHA_C);

    // 404 on save transitions to missing while preserving '# Version C'
    const save2 = beginDraftSave(store, key);
    expect(save2.ok).toBe(true);
    if (!save2.ok) return;
    failDraftSave(store, key, save2.generation, { status: 404, code: 'not_found', message: 'Not found' });
    const missing = getSpaceDraft(store.state, 'host-1', 'personal', 'Plan.md');
    expect(missing?.status).toBe('missing');
    expect(missing?.text).toBe('# Version C');

    // Reload latest restores clean state
    reloadDraftFromRemote(store, key, { text: '# Version A', baseSha256: SHA_A, revision: 't4:11' });
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Plan.md')?.status).toBe('clean');
  });

  it('preserves dirty draft across SpaceDenied or transient load failure', () => {
    const store = createSpacePageDraftStore();
    const key = spaceDraftKey('host-1', 'personal', 'Plan.md');
    const load = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Plan.md', revision: 't1:11' });
    completeDraftLoad(store, key, load.generation, { text: '# Version A', baseSha256: SHA_A, revision: 't1:11' });
    editDraftText(store, key, '# Unsaved work');

    const reload = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Plan.md' });
    expect(reload.hasUnsavedDraft).toBe(true);
    failDraftLoad(store, key, reload.generation, { code: 'denied', message: 'Access denied' });

    const entry = getSpaceDraft(store.state, 'host-1', 'personal', 'Plan.md');
    expect(entry?.status).toBe('denied');
    expect(isSpaceDraftDirty(entry)).toBe(true);
    expect(entry?.text).toBe('# Unsaved work');
  });

  it('handles clean reload, missing listing, read-only load failures, 409/generic save errors, discard, and clear', () => {
    const store = createSpacePageDraftStore();
    const key = spaceDraftKey('host-1', 'personal', 'Notes.md');
    seedCreatedDraft(store, {
      hostId: 'host-1',
      spaceId: 'personal',
      path: 'Notes.md',
      text: '# Notes',
      baseSha256: SHA_A,
      revision: 't1:7',
    });

    // Clean listing revision change triggers reload
    expect(reconcileListingRevision(store, key, 't2:9')).toBe('reload');
    // Missing listing while clean marks missing
    expect(reconcileListingRevision(store, key, undefined)).toBe('missing');
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Notes.md')?.status).toBe('missing');

    // Load failure with too_large sets readOnlyReason
    const loadTooLarge = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Big.md' });
    failDraftLoad(store, loadTooLarge.key, loadTooLarge.generation, { code: 'too_large', message: 'Too big' });
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Big.md')?.readOnlyReason).toBe('Too big');

    // Load failure with 404 sets missing
    const loadMissing = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Gone.md' });
    failDraftLoad(store, loadMissing.key, loadMissing.generation, { code: 'not_found', message: 'Gone' });
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Gone.md')?.status).toBe('missing');

    // Save 409 conflict & generic error
    const load3 = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Edit.md', revision: 't1:7' });
    completeDraftLoad(store, load3.key, load3.generation, { text: '# A', baseSha256: SHA_A, revision: 't1:7' });
    editDraftText(store, load3.key, '# B');
    const save409 = beginDraftSave(store, load3.key);
    expect(save409.ok).toBe(true);
    if (save409.ok) {
      failDraftSave(store, load3.key, save409.generation, { status: 409, code: 'conflict', message: 'Conflict' });
      expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Edit.md')?.status).toBe('conflict');
    }

    rebaseDraftForKeepMine(store, load3.key, { baseSha256: SHA_B, revision: 't2:7' });
    const save500 = beginDraftSave(store, load3.key);
    if (save500.ok) {
      failDraftSave(store, load3.key, save500.generation, { status: 500, code: 'unknown', message: 'Server error' });
      expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Edit.md')?.status).toBe('error');
    }

    discardDraft(store, load3.key);
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Edit.md')?.status).toBe('clean');

    clearDraft(store, key);
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Notes.md')).toBeUndefined();
  });

  it('guards missing keys, read-only edits, reverting text to baseText, stale save completions, and invalid SHAs', () => {
    const store = createSpacePageDraftStore();
    const missingKey = spaceDraftKey('host-1', 'personal', 'NoSuch.md');

    expect(hasAnyDirtySpaceDraft(store.state)).toBe(false);
    editDraftText(store, missingKey, 'ignored');
    expect(beginDraftSave(store, missingKey).ok).toBe(false);
    expect(
      completeDraftSave(store, missingKey, 1, 1, { savedText: '', sha256: SHA_A, revision: 'r1' }).hasNewerEdits,
    ).toBe(false);
    failDraftSave(store, missingKey, 1, { status: 500, code: 'unknown', message: 'err' });
    expect(reconcileListingRevision(store, missingKey, 'r1')).toBe('unchanged');
    rebaseDraftForKeepMine(store, missingKey, { baseSha256: SHA_A, revision: 'r1' });
    reloadDraftFromRemote(store, missingKey, { text: '# X', baseSha256: SHA_A, revision: 'r1' });
    discardDraft(store, missingKey);

    // Read-only entry blocks edits and saves
    const ro = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Bin.md' });
    failDraftLoad(store, ro.key, ro.generation, { code: 'invalid_utf8', message: 'Binary file' });
    editDraftText(store, ro.key, 'nope');
    expect(beginDraftSave(store, ro.key).ok).toBe(false);
    expect(reconcileListingRevision(store, ro.key, 'r2')).toBe('reload');

    // Loading entry ignores listing revision and stale failure
    const loading = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Load.md' });
    expect(reconcileListingRevision(store, loading.key, 'r1')).toBe('unchanged');
    failDraftLoad(store, loading.key, loading.generation + 99, { code: 'unknown', message: 'stale' });
    completeDraftLoad(store, loading.key, loading.generation, { text: '# A', baseSha256: 'bad-sha', revision: 'r1' });
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Load.md')?.status).toBe('error');

    // Edit then revert to baseText returns to clean; clean save succeeds with hasNewerEdits=false
    const ok = beginDraftLoad(store, { hostId: 'host-1', spaceId: 'personal', path: 'Ok.md', revision: 'r1' });
    completeDraftLoad(store, ok.key, ok.generation, { text: '# A', baseSha256: SHA_A, revision: 'r1' });
    editDraftText(store, ok.key, '# B');
    editDraftText(store, ok.key, '# A');
    expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Ok.md')?.status).toBe('clean');

    editDraftText(store, ok.key, '# B');
    const save = beginDraftSave(store, ok.key);
    expect(save.ok).toBe(true);
    // While saving, listing revision is unchanged
    expect(reconcileListingRevision(store, ok.key, 'r1')).toBe('unchanged');
    if (save.ok) {
      // Stale generation complete/fail are ignored
      completeDraftSave(store, ok.key, save.generation + 1, save.submittedVersion, {
        savedText: '# B',
        sha256: SHA_B,
        revision: 'r2',
      });
      failDraftSave(store, ok.key, save.generation + 1, { status: 500, code: 'unknown', message: 'stale' });
      const ack = completeDraftSave(store, ok.key, save.generation, save.submittedVersion, {
        savedText: '# B',
        sha256: SHA_B,
        revision: 'r2',
      });
      expect(ack.hasNewerEdits).toBe(false);
      expect(getSpaceDraft(store.state, 'host-1', 'personal', 'Ok.md')?.status).toBe('clean');
    }

    // Invalid SHA on rebase/reload is safely ignored
    rebaseDraftForKeepMine(store, ok.key, { baseSha256: 'not-hex', revision: 'r3' });
    reloadDraftFromRemote(store, ok.key, { text: '# C', baseSha256: 'not-hex', revision: 'r3' });
    expect(beginDraftSave(store, ok.key).ok).toBe(false);
  });

  it('distinguishes load vs save errors, clean 404 vs dirty missing, 0-byte files, and tightened beginDraftSave', () => {
    const store = createSpacePageDraftStore();
    const SHA_EMPTY = sha256HexSync(new Uint8Array(0));

    // Unverified first-read error locks editor and refuses save
    const firstErr = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'Err.md' });
    failDraftLoad(store, firstErr.key, firstErr.generation, { status: 503, code: 'unknown' });
    const errEntry = getSpaceDraft(store.state, 'h1', 'personal', 'Err.md');
    expect(errEntry?.status).toBe('error');
    expect(errEntry?.failedOp).toBe('load');
    expect(isSpaceDraftDirty(errEntry)).toBe(false);
    editDraftText(store, firstErr.key, 'should not edit');
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'Err.md')?.text).toBe('');
    expect(beginDraftSave(store, firstErr.key)).toEqual({ ok: false, reason: 'missing_sha256' });

    // 0-byte empty file has a valid SHA-256 and stays editable & saveable
    const emptyLoad = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'Empty.md' });
    completeDraftLoad(store, emptyLoad.key, emptyLoad.generation, {
      text: '',
      baseSha256: SHA_EMPTY,
      revision: 't0:0',
    });
    editDraftText(store, emptyLoad.key, '# Started');
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'Empty.md')?.status).toBe('dirty');
    const emptySave = beginDraftSave(store, emptyLoad.key);
    expect(emptySave.ok).toBe(true);

    // Save error records failedOp='save' and allows single-action retry via beginDraftSave
    if (emptySave.ok) {
      failDraftSave(store, emptyLoad.key, emptySave.generation, { status: 500, code: 'unknown' });
      const failed = getSpaceDraft(store.state, 'h1', 'personal', 'Empty.md');
      expect(failed?.status).toBe('error');
      expect(failed?.failedOp).toBe('save');
      expect(hasLocalDraftChanges(failed)).toBe(true);
      expect(isSpaceDraftDirty(failed)).toBe(true);
      expect(beginDraftSave(store, emptyLoad.key).ok).toBe(true);
    }

    // Clean 404 is missing but NOT dirty
    const cleanMissing = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'Gone.md' });
    failDraftLoad(store, cleanMissing.key, cleanMissing.generation, { status: 404, code: 'not_found' });
    const goneEntry = getSpaceDraft(store.state, 'h1', 'personal', 'Gone.md');
    expect(goneEntry?.status).toBe('missing');
    expect(hasLocalDraftChanges(goneEntry)).toBe(false);
    expect(isSpaceDraftDirty(goneEntry)).toBe(false);
    expect(beginDraftSave(store, cleanMissing.key)).toEqual({ ok: false, reason: 'invalid_status' });

    // Refuses save in conflict, read_only, and denied; discardDraft invalidates conflict entry
    const cLoad = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'Conf.md', revision: 'r1' });
    completeDraftLoad(store, cLoad.key, cLoad.generation, { text: '# A', baseSha256: SHA_A, revision: 'r1' });
    editDraftText(store, cLoad.key, '# B');
    expect(reconcileListingRevision(store, cLoad.key, 'r2')).toBe('conflict');
    expect(beginDraftSave(store, cLoad.key)).toEqual({ ok: false, reason: 'invalid_status' });
    discardDraft(store, cLoad.key);
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'Conf.md')).toBeUndefined();

    // read_only and denied preserve dirty buffer and refuse save
    const roLoad = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'Ro.md', revision: 'r1' });
    completeDraftLoad(store, roLoad.key, roLoad.generation, { text: '# A', baseSha256: SHA_A, revision: 'r1' });
    editDraftText(store, roLoad.key, '# Local');
    const roSave = beginDraftSave(store, roLoad.key);
    expect(roSave.ok).toBe(true);
    if (roSave.ok) {
      failDraftSave(store, roLoad.key, roSave.generation, { status: 403, code: 'read_only' });
      const roEntry = getSpaceDraft(store.state, 'h1', 'personal', 'Ro.md');
      expect(roEntry?.status).toBe('read_only');
      expect(isSpaceDraftDirty(roEntry)).toBe(true);
      expect(beginDraftSave(store, roLoad.key)).toEqual({ ok: false, reason: 'invalid_status' });
    }
    markDraftAccessState(store, roLoad.key, 'denied');
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'Ro.md')?.status).toBe('denied');
    expect(beginDraftSave(store, roLoad.key)).toEqual({ ok: false, reason: 'invalid_status' });
  });

  it('keeps nextGeneration monotonic and scopes syncDraftOwner to PO_CLOUD_HOST_ID while preserving local drafts', () => {
    const store = createSpacePageDraftStore();
    const CLOUD = '00000000-0000-4000-8000-0000000c10d0';

    syncDraftOwner(store, 'acct-a', CLOUD);
    const localLoad = beginDraftLoad(store, { hostId: 'local-host', spaceId: 'personal', path: 'Local.md' });
    completeDraftLoad(store, localLoad.key, localLoad.generation, { text: '# Local', baseSha256: SHA_A });
    editDraftText(store, localLoad.key, '# Local edited');

    const cloudLoad = beginDraftLoad(store, {
      hostId: CLOUD,
      spaceId: 'personal',
      path: 'Plan.md',
      ownerKey: 'acct-a',
    });
    completeDraftLoad(store, cloudLoad.key, cloudLoad.generation, { text: '# Cloud A', baseSha256: SHA_A });
    editDraftText(store, cloudLoad.key, '# Cloud A edited');

    // Sign out purges cloud drafts, preserves local drafts, and bumps generation monotonically
    expect(syncDraftOwner(store, null, CLOUD)).toBe(true);
    expect(getSpaceDraft(store.state, CLOUD, 'personal', 'Plan.md')).toBeUndefined();
    expect(getSpaceDraft(store.state, 'local-host', 'personal', 'Local.md')?.text).toBe('# Local edited');
    expect(isDraftOwnerCurrent(store, CLOUD, CLOUD, 'acct-a')).toBe(false);
    expect(isDraftOwnerCurrent(store, 'local-host', CLOUD, 'acct-a')).toBe(true);

    // Account B opening same path gets a strictly higher generation than Account A
    syncDraftOwner(store, 'acct-b', CLOUD);
    const cloudLoadB = beginDraftLoad(store, {
      hostId: CLOUD,
      spaceId: 'personal',
      path: 'Plan.md',
      ownerKey: 'acct-b',
    });
    expect(cloudLoadB.generation).toBeGreaterThan(cloudLoad.generation);
    // Late Account A load completion is ignored
    completeDraftLoad(store, cloudLoad.key, cloudLoad.generation, { text: '# Stale A', baseSha256: SHA_A });
    expect(getSpaceDraft(store.state, CLOUD, 'personal', 'Plan.md')?.status).toBe('loading');
  });

  it('covers revision keys, load-error states, and denied/read_only recovery branches', () => {
    expect(spaceRevisionKey(1234, 10)).toBe('1234:10');
    expect(spaceRevisionKey('not-a-date', 10)).toBe('not-a-date:10');
    expect(spaceRevisionKey('2026-01-01T00:00:00.000Z', 10)).toBe('1767225600000:10');

    const store = createSpacePageDraftStore();
    const loadRo = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'A.md', revision: 'r1' });
    failDraftLoad(store, loadRo.key, loadRo.generation, { status: 403, code: 'read_only' });
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'A.md')?.status).toBe('read_only');

    const loadDenied = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'B.md', revision: 'r1' });
    failDraftLoad(store, loadDenied.key, loadDenied.generation, { status: 403 });
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'B.md')?.status).toBe('denied');

    const loadErr = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'C.md', revision: 'r1' });
    failDraftLoad(store, loadErr.key, loadErr.generation, { status: 500 });
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'C.md')?.status).toBe('error');
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'C.md')?.failedOp).toBe('load');

    // Recovery of dirty denied draft via completeDraftLoad keeps local edits as dirty
    const dirtyLoad = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'D.md', revision: 'r1' });
    completeDraftLoad(store, dirtyLoad.key, dirtyLoad.generation, {
      text: '# Base',
      baseSha256: SHA_A,
      revision: 'r1',
    });
    editDraftText(store, dirtyLoad.key, '# Local');
    markDraftAccessState(store, dirtyLoad.key, 'denied');
    const retry = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'D.md', revision: 'r1' });
    completeDraftLoad(store, retry.key, retry.generation, { text: '# Base', baseSha256: SHA_A, revision: 'r1' });
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'D.md')?.status).toBe('dirty');
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'D.md')?.text).toBe('# Local');

    // Clean entry remote revision change requests reload
    const cleanLoad = beginDraftLoad(store, { hostId: 'h1', spaceId: 'personal', path: 'E.md', revision: 'r1' });
    completeDraftLoad(store, cleanLoad.key, cleanLoad.generation, { text: '# E', baseSha256: SHA_A, revision: 'r1' });
    expect(reconcileListingRevision(store, cleanLoad.key, 'r2')).toBe('reload');
    reloadDraftFromRemote(store, cleanLoad.key, { text: '# E2', baseSha256: SHA_B, revision: 'r2' });
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'E.md')?.text).toBe('# E2');
    clearDraft(store, cleanLoad.key);
    expect(getSpaceDraft(store.state, 'h1', 'personal', 'E.md')).toBeUndefined();
  });
});
