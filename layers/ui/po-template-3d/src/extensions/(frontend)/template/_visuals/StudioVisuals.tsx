import { defaultHostId, sessionsStore, splitHostId } from '@agimon-ai/po-web-dashboard';
import { useStore } from '@tanstack/react-store';
import { createContext, useContext, useRef, useState, type ReactNode } from 'react';

import { advanceHandoff, type Handoff } from '../_domain/handoff';
import {
  restoreComfort,
  type Comfort,
  storageKey,
  validBinding,
  type VerifiedOwnerSignal,
  type VisualBinding,
} from '../_domain/visuals';
import { useDecoded } from './assets';
import { Pending, Refusal, choices, type Choice } from './handoff';
import { StudioVisuals } from './VisualsDialog';

interface Personal {
  comfort: Comfort;
  bindings: VisualBinding[];
}
interface Visuals {
  owner: VerifiedOwnerSignal;
  comfort: Comfort;
  setComfort: (next: Comfort) => void;
  scenery: HTMLImageElement | undefined;
  portraits: ReadonlyMap<string, string>;
  openVisuals: () => void;
}
const Context = createContext<Visuals | null>(null);
export function useStudioVisuals() {
  const value = useContext(Context);
  if (!value) throw new Error('StudioVisualsProvider is required');
  return value;
}
interface Props {
  owner: VerifiedOwnerSignal;
  workspaceId: string | null;
  workspaceName: string;
  onSelect: (id: string) => void;
  children: ReactNode;
}

function restore(key: string | null): Personal {
  const defaults: Personal = { comfort: restoreComfort({ light: 'dusk' }), bindings: [] };
  if (!key) return defaults;
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '{}') as Partial<Personal>;
    if (saved.comfort) defaults.comfort = restoreComfort(saved.comfort);
    if (Array.isArray(saved.bindings)) defaults.bindings = saved.bindings.filter(validBinding);
  } catch (error) {
    if (typeof globalThis.reportError === 'function')
      globalThis.reportError(
        new Error('Outback: could not load visual preferences, using defaults.', { cause: error }),
      );
    return defaults;
  }
  return defaults;
}

export function StudioVisualsProvider(props: Props) {
  const { owner } = props;
  return <OwnerScope key={JSON.stringify([owner.status, storageKey(owner), owner.authGeneration])} {...props} />;
}
function OwnerScope({ owner, workspaceId, workspaceName, onSelect, children }: Props) {
  const key = storageKey(owner);
  const [personal, setPersonal] = useState(() => restore(key));
  const [saveFailed, setSaveFailed] = useState(false);
  function save(next: Personal) {
    setPersonal(next);
    if (!key) return;
    try {
      localStorage.setItem(key, JSON.stringify(next));
      setSaveFailed(false);
    } catch {
      setSaveFailed(true);
    }
  }
  const sessions = useStore(sessionsStore, (state) => state);
  const options = workspaceId ? choices(workspaceId) : [];
  const hostId = (workspaceId ? splitHostId(workspaceId)?.hostId : undefined) ?? defaultHostId() ?? 'local';
  const present = (id: string) => options.some((option) => option.sessionId === id);
  const current = personal.bindings.filter(
    (binding) => binding.hostId === hostId && binding.qualifiedWorkspaceId === workspaceId,
  );
  const [room, setRoom] = useState<string | null>(null);
  const [candidate, setCandidate] = useState<VisualBinding | null>(null);
  function close() {
    setRoom(null);
    setCandidate(null);
  }
  if (room && room !== workspaceId) close();
  const visible = current.filter(
    (binding) => present(binding.sourceSessionId) && (binding.targetKind === 'scenery' || present(binding.targetId)),
  );
  const preview =
    candidate &&
    room === workspaceId &&
    validBinding(candidate) &&
    present(candidate.sourceSessionId) &&
    (candidate.targetKind === 'scenery' || present(candidate.targetId))
      ? candidate
      : null;
  const results = useDecoded(preview ? [...visible, preview] : visible);
  const portraits = new Map<string, string>();
  let scenery: HTMLImageElement | undefined;
  for (const binding of visible) {
    const result = results.get(binding);
    if (result && typeof result !== 'string') {
      if (binding.targetKind === 'scenery') scenery = result.image;
      else portraits.set(binding.targetId, result.image.src);
    }
  }
  function change(binding: VisualBinding, apply: boolean) {
    if (apply && (!preview || preview !== binding || typeof results.get(binding) !== 'object')) return;
    const bindings = personal.bindings.filter(
      (item) => !current.includes(item) || item.targetId !== binding.targetId || item.targetKind !== binding.targetKind,
    );
    if (apply) bindings.push(binding);
    save({ ...personal, bindings });
    setCandidate(null);
  }
  const [handoff, setHandoff] = useState<Handoff>({ phase: 'idle' });
  const [last, setLast] = useState<Choice | null>(null);
  const locked = useRef(false);
  function start(destination: Choice, prompt: string) {
    if (
      locked.current ||
      !workspaceId ||
      !choices(workspaceId).some((item) => item.sessionId === destination.sessionId)
    )
      return;
    const next = advanceHandoff(handoff, {
      type: 'start',
      workspaceId,
      destination,
      prompt,
      requestId: crypto.randomUUID(),
      now: Date.now(),
    });
    if (next.phase !== 'pending') return;
    locked.current = true;
    setLast(destination);
    setHandoff(next);
    close();
    onSelect(destination.sessionId);
  }
  return (
    <Context.Provider
      value={{
        owner,
        comfort: personal.comfort,
        setComfort: (comfort) => save({ ...personal, comfort }),
        scenery,
        portraits,
        openVisuals: () => setRoom(workspaceId),
      }}
    >
      {children}
      {saveFailed && (
        <output className="fixed bottom-3 left-3 z-50 bg-po-panel p-3 text-po-hi">
          Outback changes are only available in memory. Browser storage is unavailable.
        </output>
      )}
      {room && room === workspaceId && (
        <StudioVisuals
          {...{ workspaceName, hostId, options, current, candidate, setCandidate, change, close, results }}
          start={start}
          workspaceId={room}
          last={last?.sessionId}
          unavailable={sessions.hydrated && current.length !== visible.length}
        />
      )}
      {handoff.phase === 'pending' && (
        <Pending
          key={handoff.requestId}
          request={handoff}
          workspaceId={workspaceId}
          finish={(next) => {
            locked.current = false;
            setHandoff(next);
          }}
        />
      )}
      {handoff.phase === 'refused' && last && (
        <Refusal
          name={last.name}
          prompt={handoff.prompt}
          retry={
            workspaceId === handoff.workspaceId && present(last.sessionId)
              ? () => start(last, handoff.prompt)
              : undefined
          }
          close={() => setHandoff({ phase: 'idle' })}
        />
      )}
    </Context.Provider>
  );
}
