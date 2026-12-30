import type { StarterPo } from '@agimon-ai/po-web-dashboard/core';
import { Store } from '@tanstack/store';
import * as SecureStore from 'expo-secure-store';

const SENT_FROM_PHONE_KEY = 'po.sent-from-phone';
const FIRST_SESSION_WELCOME_KEY = 'po.first-session-welcome';
const FIRST_HOME_AT_KEY = 'po.first-home-at';
const SET = '1';

/** The session first run opened, and what its Po greets the person with until the first message. */
export interface FirstSessionWelcome {
  sessionId: string;
  poId: StarterPo['id'];
  name: string;
  interests: string;
}

/**
 * ponytail: this phone only, as the web keeps its own; another device shows the plain empty
 * conversation. Move it to the session's metadata if the welcome should follow the person.
 */
export const firstSessionWelcomeStore = new Store<FirstSessionWelcome | null>(null);

export function loadFirstSessionWelcome(): void {
  SecureStore.getItemAsync(FIRST_SESSION_WELCOME_KEY)
    .then((value) => {
      if (value === null) return;
      const parsed: unknown = JSON.parse(value);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        typeof (parsed as FirstSessionWelcome).sessionId === 'string'
      )
        firstSessionWelcomeStore.setState(() => parsed as FirstSessionWelcome);
    })
    // Unreadable or malformed means no welcome; the session shows its plain empty conversation.
    .catch(() => undefined);
}

export function rememberFirstSessionWelcome(welcome: FirstSessionWelcome): void {
  firstSessionWelcomeStore.setState(() => welcome);
  SecureStore.setItemAsync(FIRST_SESSION_WELCOME_KEY, JSON.stringify(welcome)).then(
    () => undefined,
    // Kept in memory for this run; an unsaved welcome only means the plain conversation after a restart.
    () => undefined,
  );
}

/** Whether this phone has ever sent Po a message: Home's last getting-started step. */
export const sentFromPhoneStore = new Store(false);

export function loadSentFromPhone(): void {
  SecureStore.getItemAsync(SENT_FROM_PHONE_KEY).then(
    (value) => {
      if (value === SET) sentFromPhoneStore.setState(() => true);
    },
    // Unreadable means unknown, which only shows the step again; nothing else depends on it.
    () => undefined,
  );
}

export function markSentFromPhone(): void {
  if (sentFromPhoneStore.state) return;
  sentFromPhoneStore.setState(() => true);
  SecureStore.setItemAsync(SENT_FROM_PHONE_KEY, SET).then(
    () => undefined,
    // Kept in memory for this run; an unsaved flag only shows the step again next launch.
    () => undefined,
  );
}

/**
 * When this phone first showed Home paired with a computer: getting started counts its three days from here.
 * Undefined until read, null while never set. ponytail: this phone only, as the steps are about this phone.
 */
export const firstHomeAtStore = new Store<number | null | undefined>(undefined);

export function loadFirstHomeAt(): void {
  SecureStore.getItemAsync(FIRST_HOME_AT_KEY).then(
    (value) => {
      const time = value === null ? Number.NaN : Number(value);
      firstHomeAtStore.setState(() => (Number.isFinite(time) ? time : null));
    },
    // Unreadable starts the clock again, which only shows the optional steps for longer.
    () => firstHomeAtStore.setState(() => null),
  );
}

/** Starts the clock once it has been read and found unset; a stored time never moves. */
export function markFirstHomeAt(now: number): void {
  if (firstHomeAtStore.state !== null) return;
  firstHomeAtStore.setState(() => now);
  SecureStore.setItemAsync(FIRST_HOME_AT_KEY, String(now)).then(
    () => undefined,
    // Kept in memory for this run; an unsaved time only restarts the clock next launch.
    () => undefined,
  );
}
