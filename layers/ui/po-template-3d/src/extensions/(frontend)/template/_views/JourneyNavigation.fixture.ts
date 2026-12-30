import type { Conversation, Panel } from './Journey.fixture';

export interface Location {
  id: string | null;
  sheets: { panel: Panel; subject: string | null }[];
}
export interface Navigation {
  location: Location;
  sessions: readonly Conversation[];
  revision: number;
  ready: number;
  drafts: Record<string, string>;
}
export type Action =
  | { type: 'visit'; location: Location }
  | { type: 'create'; session: Conversation }
  | { type: 'ready'; revision: number }
  | { type: 'draft'; id: string; text: string }
  | { type: 'running'; id: string; value: boolean };

export function navigate(state: Navigation, action: Action): Navigation {
  switch (action.type) {
    case 'create': {
      const { session } = action;
      if (state.sessions.some((row) => row.id === session.id)) return state;
      return navigate(
        { ...state, sessions: [session, ...state.sessions] },
        { type: 'visit', location: { id: session.id, sheets: [] } },
      );
    }
    case 'visit': {
      const { location } = action;
      if (location.id !== null && !state.sessions.some((row) => row.id === location.id)) return state;
      const revision = state.revision + Number(location.id !== state.location.id);
      return { ...state, location, revision };
    }
    case 'ready':
      return action.revision === state.revision ? { ...state, ready: action.revision } : state;
    case 'draft':
      return state.location.id === action.id
        ? { ...state, drafts: { ...state.drafts, [action.id]: action.text } }
        : state;
    case 'running':
      return state.ready === state.revision && state.location.id === action.id
        ? {
            ...state,
            sessions: state.sessions.map((row) => (row.id === action.id ? { ...row, running: action.value } : row)),
          }
        : state;
  }
}

export function identify(state: Navigation) {
  const {
    location: { id, sheets },
    sessions,
    drafts,
    revision,
    ready,
  } = state;
  const selected = sessions.find((row) => row.id === id) ?? null;
  const top = sheets.at(-1);
  const subject = sessions.find((row) => row.id === (top?.subject ?? id)) ?? null;
  const opening = !!selected && ready !== revision;
  const duplicate =
    selected &&
    sessions.some((row) => row.id !== id && row.assistant === selected.assistant && row.title === selected.title);
  const label = selected ? selected.assistant + ' · ' + selected.title + (duplicate ? ' · ' + id : '') : '';
  return {
    selected,
    subject,
    opening,
    recipient: opening ? 'Opening ' + label + '…' : label,
    panel: top?.panel ?? null,
    draft: id && Object.hasOwn(drafts, id) ? (drafts[id] ?? '') : '',
  };
}

export function cast(count: number): Conversation[] {
  const names = ['Po', 'Mira', 'Tuck', 'Moth', 'Pip'];
  const titles = ['Camp notes', 'Design review', 'Build', 'Release checks', 'Research'];
  return Array.from({ length: count }, (_, index) => {
    const assistant = names[index % 5]!;
    const profile = assistant.toLowerCase();
    return {
      assistant,
      profile,
      id: index < 5 ? profile : 'visitor-' + (index + 1),
      title: titles[index % 5]!,
      running: index === 2,
    };
  });
}
