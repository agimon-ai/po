import { STARTER_POS, type StarterPo } from './starterPos';

const STORAGE_KEY = 'po.firstSessionWelcome';
const CHECKLIST_HIDDEN_KEY = 'po.firstSessionChecklistHidden';

/** Whether the person hid the first chat's setup checklist in this session. */
export function firstSessionChecklistHidden(sessionId: string | null): boolean {
  try {
    return sessionId !== null && window.localStorage.getItem(CHECKLIST_HIDDEN_KEY) === sessionId;
  } catch {
    return false;
  }
}

/** Keeps the checklist hidden for this session. ponytail: this browser only, as the welcome itself. */
export function hideFirstSessionChecklist(sessionId: string): void {
  try {
    window.localStorage.setItem(CHECKLIST_HIDDEN_KEY, sessionId);
  } catch {
    // Persistence is optional: the checklist is hidden until the page reloads.
    return;
  }
}

/** What the first session greets the person with: the Po they chose and what they said on About you. */
export interface FirstSessionWelcome {
  sessionId: string;
  poId: StarterPo['id'];
  name: string;
  interests: string;
}

/**
 * Kept for the one session onboarding opened, until that conversation has a message.
 * ponytail: this browser only. Another device shows the plain empty conversation; move it to the
 * session's own metadata if the welcome should follow the person.
 */
export function rememberFirstSessionWelcome(welcome: FirstSessionWelcome): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(welcome));
  } catch {
    // Persistence is optional: the session opens with the plain empty conversation instead.
    return;
  }
}

/** The welcome for this session and its Po, if onboarding opened it here. */
export function firstSessionWelcomeFor(
  sessionId: string | null,
): { po: StarterPo; name: string; interests: string } | undefined {
  if (sessionId === null) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null');
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const welcome = parsed as Partial<FirstSessionWelcome>;
  const po = STARTER_POS.find((entry) => entry.id === welcome.poId);
  if (welcome.sessionId !== sessionId || po === undefined) return undefined;
  return {
    po,
    name: typeof welcome.name === 'string' ? welcome.name : '',
    interests: typeof welcome.interests === 'string' ? welcome.interests : '',
  };
}
