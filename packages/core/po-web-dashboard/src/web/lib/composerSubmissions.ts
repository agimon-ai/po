import type { BeforeComposerSubmit, ComposerSubmission } from '@agimon-ai/po-core/web';

type ComposerSubmissionListener = (submission: ComposerSubmission) => void;

const listeners = new Set<ComposerSubmissionListener>();

export function onComposerSubmitted(listener: ComposerSubmissionListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function publishComposerSubmission(submission: ComposerSubmission): void {
  const snapshot: ComposerSubmission = {
    ...submission,
    contextItems: submission.contextItems.map((item) => ({ ...item })),
  };
  for (const listener of listeners) {
    try {
      listener(snapshot);
    } catch {
      // A plugin observer cannot roll back a message the session already accepted.
    }
  }
}

const actors = new Map<string, { actorId: string }>();
const beforeSubmit = new Set<BeforeComposerSubmit>();

/** Only live, interactive room bindings can identify the sender. */
export function bindComposerSubmitActor(sessionId: string, actorId: string): () => void {
  const binding = Object.freeze({ actorId });
  actors.set(sessionId, binding);
  return () => {
    if (actors.get(sessionId) === binding) actors.delete(sessionId);
  };
}

export function composerSubmitBinding(sessionId: string): Readonly<{ actorId: string }> | undefined {
  return actors.get(sessionId);
}

export function composerActorId(sessionId: string): string | undefined {
  return actors.get(sessionId)?.actorId;
}

export function onBeforeComposerSubmit(listener: BeforeComposerSubmit): () => void {
  beforeSubmit.add(listener);
  return () => beforeSubmit.delete(listener);
}

export function captureComposerSubmit(input: Parameters<BeforeComposerSubmit>[0]): () => void {
  const actor = actors.get(input.sessionId);
  const callbacks = new Map<BeforeComposerSubmit, () => void>();
  if (input.submissionKind !== 'ordinary_submit' || !actor?.actorId || actor.actorId !== input.actorId)
    return () => undefined;
  for (const listener of beforeSubmit) {
    try {
      const accepted = listener({ ...input });
      if (accepted) callbacks.set(listener, accepted);
    } catch {
      // Observers cannot prevent Send.
    }
  }
  return () => {
    for (const [listener, accepted] of callbacks) {
      callbacks.delete(listener);
      if (actors.get(input.sessionId) !== actor || !beforeSubmit.has(listener)) continue;
      try {
        accepted();
      } catch {
        // Playback failures cannot roll back admission.
      }
    }
  };
}
