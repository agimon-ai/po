export interface Conversation {
  id: string;
  assistant: string;
  title: string;
  profile: string;
  running: boolean;
}

export type Panel =
  | 'home'
  | 'sessions'
  | 'create'
  | 'monitor'
  | 'settings'
  | 'metrics'
  | 'queue'
  | 'activity'
  | 'tools'
  | 'git'
  | 'calendar'
  | 'sessionCalendar'
  | 'document'
  | 'image'
  | 'tasks'
  | 'author'
  | 'requests';
export interface Preferences {
  day: boolean;
  reduced: boolean;
  paused: boolean;
  opacity: number;
  dark: boolean;
}

// One owner per mounted journey. Panels stack above the persistent stage and composer.
export interface Journey {
  sessions: readonly Conversation[];
  selected: Conversation | null;
  recipient: string;
  opening: boolean;
  draft: string;
  setDraft(value: string): void;
  setRunning(value: boolean): void;
  select(id: string): void;
  create(session: Conversation): void;
  panel: Panel | null;
  ancestors?: Panel[];
  initialActions?: boolean;
  open(panel: Panel, sessionId?: string): void;
  back(): void;
  subject: Conversation | null;
  width: number;
  height: number;
  // Reserve the left side on desktop and the region above the dock on compact screens.
  compact: boolean;
  chatSize: number;
  dockHeight: number;
  preferences: Preferences;
  preview(value: Preferences): void;
  graphicsLost: boolean;
  retryGraphics(): void;
}

export function bounds(width: number, height: number) {
  const compact = width < 850;
  const dockHeight = 84;
  const chatSize = compact
    ? Math.min(296, Math.floor((height - dockHeight) * 0.56))
    : Math.min(440, Math.round(width * 0.39));
  return { width, height, compact, dockHeight, chatSize };
}
