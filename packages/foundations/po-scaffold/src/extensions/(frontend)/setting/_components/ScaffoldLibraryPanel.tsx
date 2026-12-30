import { useT } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ScaffoldSetsPayload } from '../../../../types/apiRoutes';
import type { ScaffoldSetBaseline, ScaffoldSetScope, ScaffoldSetView } from '../../../../types/scaffold';
import {
  prepareScaffoldSetRemoval,
  readScaffoldSets,
  removeScaffoldSet,
  type ScaffoldRequest,
  setScaffoldSetEnabled,
} from '../_lib/scaffoldSettingsApi';
import { ScaffoldLibraryView, type ScaffoldRemovalView } from './ScaffoldLibraryView';

const SCAFFOLD_LOG_RANK = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60, none: 100 } as const;

function emitScaffoldWarning(message: string): void {
  const raw = (globalThis as { __PO_LOG_LEVEL__?: unknown }).__PO_LOG_LEVEL__;
  const token = typeof raw === 'string' ? raw.trim().toLowerCase() : undefined;
  const min =
    token === 'trace' || token === 'all'
      ? 'trace'
      : token === 'debug'
        ? 'debug'
        : token === 'info'
          ? 'info'
          : token === 'warn' || token === 'warning'
            ? 'warn'
            : token === 'error'
              ? 'error'
              : token === 'fatal'
                ? 'fatal'
                : token === 'none' || token === 'silent' || token === 'off'
                  ? 'none'
                  : 'info';
  if (SCAFFOLD_LOG_RANK.warn < SCAFFOLD_LOG_RANK[min]) return;
  const sink = (globalThis as { console?: { warn?: (...args: unknown[]) => void; log?: (...args: unknown[]) => void } })
    .console;
  const fn = sink?.warn ?? sink?.log;
  if (typeof fn === 'function') fn.call(sink, message);
}

export interface ScaffoldLibraryPanelProps {
  request: ScaffoldRequest;
  requestWithStepUp: ScaffoldRequest;
  /** The repository whose sets and choices this page shows; absent on the host page. */
  repositoryId?: string;
}

interface Failure {
  message: string;
  /** The set a refused change belongs to. */
  at?: string;
  /** The list itself could not be read. */
  load?: boolean;
}

const messageOf = (cause: unknown, fallback: string) => (cause instanceof Error ? cause.message : fallback);
/** The host refused a remove because the set, or what replaces it, is no longer what the person confirmed. */
const changedSince = (cause: unknown) => (cause as { changed?: unknown } | undefined)?.changed === true;

/** The connected page: reads through the host transport, changes behind a passkey step-up. */
export function ScaffoldLibraryPanel({ request, requestWithStepUp, repositoryId }: ScaffoldLibraryPanelProps) {
  const t = useT();
  const [sets, setSets] = useState<readonly ScaffoldSetView[]>();
  const [scope, setScope] = useState<ScaffoldSetScope>(repositoryId ? 'workspace' : 'host');
  const [levels, setLevels] = useState<Pick<ScaffoldSetsPayload, 'host' | 'personal'>>({});
  const [failure, setFailure] = useState<Failure>();
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [removal, setRemoval] = useState<ScaffoldRemovalView & { baseline: ScaffoldSetBaseline }>();
  // Each read and change takes a number; only the newest one may put its answer on screen.
  const latest = useRef(0);
  const changing = useRef(false);

  const load = useCallback(async () => {
    const token = ++latest.current;
    try {
      const payload = await readScaffoldSets(request, repositoryId);
      if (token !== latest.current) return;
      setSets(payload.sets);
      setScope(payload.scope);
      setLevels({ host: payload.host, personal: payload.personal });
      setFailure(undefined);
    } catch (cause) {
      if (token !== latest.current) {
        // A newer read or change owns the screen; this failure is recorded, not shown over it.
        emitScaffoldWarning(
          `Scaffold: a superseded read of the template sets failed: ${messageOf(cause, String(cause))}`,
        );
        return;
      }
      setFailure({
        message: messageOf(
          cause,
          t('scaffold.ui.poCouldNotReadYourTemplateSets', 'Po could not read your template sets.'),
        ),
        load: true,
      });
    }
  }, [request, repositoryId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // Another tab, or Po in Help mode, may have changed the sets while this one was hidden.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !changing.current) void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);

  /** Runs one change for a set. The list moves only to what the host answered, never ahead of it. */
  const change = async (
    id: string,
    work: () => Promise<{ sets: readonly ScaffoldSetView[] } | void>,
    fallback: string,
  ) => {
    const token = ++latest.current;
    changing.current = true;
    setBusy(id);
    try {
      const answer = await work();
      if (answer && token === latest.current) setSets(answer.sets);
      setFailure(undefined);
      return true;
    } catch (cause) {
      // Reload first: a successful reload clears the error, and this one must stay on screen.
      await load();
      setFailure({ message: messageOf(cause, fallback), at: id });
      return false;
    } finally {
      changing.current = false;
      setBusy(undefined);
    }
  };

  /** A person's own set is changed at their level; any other at this page's. */
  const levelOf = (id: string) =>
    sets?.find((set) => set.id === id)?.origin === 'personal' ? { scope: 'personal' as const } : {};
  const removeFailed = t('scaffold.ui.poCouldNotRemoveThisTemplateSet', 'Po could not remove this template set.');

  /** Asks the host what removing the set or layer does now; the dialog shows that answer and the remove carries it. */
  const prepare = (id: string, changed: boolean, removeScope?: ScaffoldSetScope) =>
    change(
      id,
      async () => {
        const ref = removeScope ? { id, scope: removeScope } : { id, ...levelOf(id) };
        const prepared = await prepareScaffoldSetRemoval(request, ref, repositoryId);
        setRemoval({ id, changed, ...(removeScope ? { scope: removeScope } : {}), ...prepared });
      },
      removeFailed,
    );

  const confirmRemove = async (id: string, removeScope?: ScaffoldSetScope) => {
    const baseline = removal?.baseline;
    if (!baseline) return;
    const targetScope = removeScope ?? removal?.scope;
    let stale = false;
    let remainingSets: readonly ScaffoldSetView[] | undefined;
    const removed = await change(
      id,
      async () => {
        try {
          const ref = targetScope ? { id, scope: targetScope, baseline } : { id, ...levelOf(id), baseline };
          const answer = await removeScaffoldSet(requestWithStepUp, ref, repositoryId);
          remainingSets = answer.sets;
          return answer;
        } catch (cause) {
          stale = changedSince(cause);
          throw cause instanceof Error ? cause : new Error(removeFailed, { cause });
        }
      },
      removeFailed,
    );
    if (removed && (!selected || !remainingSets?.some((entry) => entry.id === selected))) setSelected(undefined);
    // Stale: ask again with the outcome as it stands now. Gone or refused: the error says why.
    if (removed || !stale || !(await prepare(id, true, targetScope))) setRemoval(undefined);
  };

  return (
    <ScaffoldLibraryView
      scope={scope}
      {...(levels.host ? { host: levels.host } : {})}
      personal={levels.personal === true}
      sets={sets}
      error={failure?.message}
      {...(failure?.at === undefined ? {} : { errorAt: failure.at })}
      loadFailed={failure?.load === true}
      selected={selected}
      busy={busy}
      {...(removal ? { removal } : {})}
      onRetry={() => void load()}
      onOpen={setSelected}
      onBack={() => setSelected(undefined)}
      onToggle={(id, enabled, at) =>
        void change(
          id,
          () => setScaffoldSetEnabled(requestWithStepUp, { id, enabled, scope: at }, repositoryId),
          t('scaffold.ui.poCouldNotChangeThisTemplateSet', 'Po could not change this template set.'),
        )
      }
      onAskRemove={(id, removeScope) => void prepare(id, false, removeScope)}
      onCancelRemove={() => setRemoval(undefined)}
      onConfirmRemove={(id, removeScope) => void confirmRemove(id, removeScope)}
    />
  );
}
