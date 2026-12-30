// The panel and its parent can both remain mounted during dismissal.
const pending = new Set<string>();
const FOCUS_RETRY_MS = 50;
const MAX_RETRIES = 20;

/** Only the focus step can be retried. Never replay an append or invoke a submit action. */
export function handoffDraft(
  sessionId: string,
  text: string,
  host: {
    eligible: () => boolean;
    append: (text: string) => void;
    reveal: () => void;
    focus: () => boolean;
  },
): void {
  if (!text.trim() || pending.has(sessionId) || !host.eligible()) return;
  pending.add(sessionId);
  let retries = 0;
  const focus = () => {
    if (host.eligible() && !host.focus() && retries++ < MAX_RETRIES) {
      setTimeout(focus, FOCUS_RETRY_MS);
    } else pending.delete(sessionId);
  };
  try {
    host.append(text);
    host.reveal();
    setTimeout(focus, FOCUS_RETRY_MS);
  } catch (error) {
    pending.delete(sessionId);
    throw error;
  }
}
