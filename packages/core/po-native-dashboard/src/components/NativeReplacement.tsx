import { useT } from '@agimon-ai/po-core/native';
import { Button, InfoStrip } from '@agimon-ai/po-native-components';
import {
  offlineOutboxStore,
  replaceOutboxItem,
  undoOutboxReplacement,
  resolveReplacementConflict,
  verifiedOutboxDestination,
  splitHostId,
  type OutboxComposer,
  type OutboxItem,
  type ReplacementRecord,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import type { Store } from '@tanstack/store';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';

import { OfflineOutboxStrip } from './OfflineOutboxStrip';
import { OriginalMessage, ReplacementChoices } from './ReplacementChoices';

type Drafts = Store<Record<string, string>>;
export function nativeReplacementOwner(sessionId: string, drafts: Drafts | undefined) {
  if (!drafts) return;
  const host = splitHostId(sessionId)?.hostId;
  if (!host) return;
  let active = false;
  let revision = 0;
  const readDraft = () => drafts.state[sessionId] ?? '';
  const matches = (item: OutboxItem) =>
    item.sessionId === sessionId && item.authority === host && verifiedOutboxDestination(item);
  return {
    matches,
    mount() {
      active = true;
      let previous = readDraft();
      const subscription = drafts.subscribe(() => {
        const next = readDraft();
        if (next !== previous) {
          revision++;
          previous = next;
        }
      });
      return () => {
        active = false;
        subscription.unsubscribe();
      };
    },
    read(item: OutboxItem) {
      return active && matches(item) ? { draft: readDraft(), revision } : null;
    },
    commit(draft: string) {
      if (readDraft() === draft) revision++;
      drafts.setState((state) => ({ ...state, [sessionId]: draft }));
    },
  };
}
export function useNativeReplacement(sessionId: string, drafts: Drafts | undefined, generation?: string) {
  const t = useT();
  const items = useStore(offlineOutboxStore, (state) => (drafts ? state : undefined));
  const [pending, setPending] = useState<{ owner: OutboxComposer; record: ReplacementRecord }>();
  const [notice, setNotice] = useState<string>();
  const busy = useRef(false);
  const owner = useMemo(() => nativeReplacementOwner(sessionId, drafts), [sessionId, drafts, generation]);
  useLayoutEffect(() => {
    setPending(undefined);
    setNotice(undefined);
    return owner?.mount();
  }, [owner]);
  const submitting = useRef(false);
  const controls = {
    beginSubmit: () => {
      if (busy.current || submitting.current) return false;
      submitting.current = true;
      return true;
    },
    finishSubmit: (accepted: boolean) => {
      submitting.current = false;
      if (accepted) {
        setPending((current) => (current?.owner === owner ? undefined : current));
        setNotice(undefined);
      }
    },
  };
  if (!owner || !items) return { ...controls, queue: null, actions: null, original: null };
  const scoped = items.filter(owner.matches);
  const paused = scoped.some((item) => item.pauseReason === 'reauth');
  const record = pending?.owner === owner ? pending.record : undefined;
  const item = record?.originalEnvelope;
  const state = item && owner.read(item);
  const failure = t(
    'nativeDashboard.composer.replaceFailed',
    'Could not update the queue. Check the current queue and draft.',
  );
  const run = async (target: OutboxItem, work: () => Promise<void>) => {
    if (busy.current || submitting.current || !owner.read(target)) return;
    busy.current = true;
    setNotice(undefined);
    try {
      await work();
    } catch {
      if (owner.read(target)) setNotice(failure);
    } finally {
      busy.current = false;
    }
  };
  const replace = (target: OutboxItem) =>
    void run(target, async () => {
      const result = await replaceOutboxItem(target.clientRequestId, owner);
      if (!owner.read(target)) return;
      if (result) setPending({ owner, record: result });
      else setNotice(failure);
    });
  const queue = scoped.length ? (
    <OfflineOutboxStrip items={scoped} onReplace={paused || record ? undefined : replace} />
  ) : null;
  if (!record || !item || !state || paused)
    return { ...controls, queue, original: null, actions: notice ? <InfoStrip message={notice} /> : null };
  const resolve = (choice: 'undo' | 'restore-original' | 'keep-draft') =>
    void run(item, async () => {
      const ok = await (choice === 'undo'
        ? undoOutboxReplacement(record, owner)
        : resolveReplacementConflict(record, owner, choice));
      if (!owner.read(item)) return;
      if (!ok) {
        setNotice(failure);
        return;
      }
      setPending(undefined);
      if (choice !== 'undo')
        setNotice(
          choice === 'restore-original'
            ? t('nativeDashboard.composer.restored', 'Original queued. Your edits are still in the draft.')
            : t('nativeDashboard.composer.kept', 'Draft kept. Nothing was queued.'),
        );
    });
  const conflict = state.revision !== record.composerRevAtReplace;
  return {
    ...controls,
    queue,
    original: conflict ? <OriginalMessage message={item.message} /> : null,
    actions: (
      <>
        {notice ? <InfoStrip message={notice} /> : null}
        {conflict ? (
          <ReplacementChoices resolve={resolve} />
        ) : (
          <Button variant="ghost" onPress={() => resolve('undo')}>
            {t('nativeDashboard.composer.undo', 'Undo')}
          </Button>
        )}
      </>
    ),
  };
}
