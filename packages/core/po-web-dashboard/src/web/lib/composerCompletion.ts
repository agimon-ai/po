import type { CommandInfo } from './sessionModel';

/**
 * The composer's `/command`, `$skill` and `@file` completion, shared by the
 * cockpit and the phone so both offer the same items for the same draft.
 */

/** Bound the result set so searches and their scrollable list stay quick even in large workspaces. */
export const MAX_COMPLETION_ITEMS = 20;
/** Pi names skill commands `skill:<name>`; the composer browses them under `$`. */
const SKILL_PREFIX = 'skill:';

export type CompletionKind = 'command' | 'skill' | 'file';
export const TRIGGER_CHARS: Record<CompletionKind, string> = { command: '/', skill: '$', file: '@' };

export interface CompletionItem {
  group?: string;
  recipientId?: string;
  /** What replaces the trigger token when accepted. */
  insert: string;
  label: string;
  detail?: string;
}

export interface CompletionTrigger {
  kind: CompletionKind;
  /** Index of the trigger character in the draft. */
  start: number;
  query: string;
}

/** The /command, $skill or @file token the caret sits in, or null when there is none. */
export function triggerTokenAt(draft: string, caret: number): CompletionTrigger | null {
  const before = draft.slice(0, caret);
  const start = Math.max(before.lastIndexOf(' '), before.lastIndexOf('\n')) + 1;
  const token = before.slice(start);
  if (token.startsWith('/') && start === 0) return { kind: 'command', start, query: token.slice(1) };
  if (token.startsWith('$') && start === 0) return { kind: 'skill', start, query: token.slice(1) };
  if (token.startsWith('@') && token.length <= 64) return { kind: 'file', start, query: token.slice(1) };
  return null;
}

/** The session's commands or skills whose shown name starts with the query, sorted. */
export function commandCompletions(
  commands: readonly CommandInfo[],
  kind: 'command' | 'skill',
  query: string,
): CompletionItem[] {
  const needle = query.toLowerCase();
  return (
    commands
      .flatMap((command) => {
        const skill = command.name.startsWith(SKILL_PREFIX);
        if (skill !== (kind === 'skill')) return [];
        const shown = skill ? command.name.slice(SKILL_PREFIX.length) : command.name;
        if (!shown.toLowerCase().startsWith(needle)) return [];
        // Skills are browsed as `$name` but Pi only answers to the real
        // `/skill:name`, so the label and the insert differ for them.
        return [{ insert: `/${command.name} `, label: `${TRIGGER_CHARS[kind]}${shown}`, detail: command.description }];
      })
      // Sort before truncating. The server answers in registration order, so an
      // unsorted slice drops an arbitrary tail once a workspace has more than
      // MAX_COMPLETION_ITEMS matches, which looks exactly like a missing skill.
      .sort((left, right) => left.label.localeCompare(right.label))
      .slice(0, MAX_COMPLETION_ITEMS)
  );
}

/**
 * The hub's file search answer as completion items, after any references
 * plugins offer for files outside the workspace, such as `artifact:plan.md`.
 */
export function fileCompletions(
  files: readonly string[],
  owned: readonly { path: string; detail?: string }[] = [],
): CompletionItem[] {
  return [
    ...owned.map(({ path, detail }) => ({ insert: `@${path} `, label: `@${path}`, ...(detail ? { detail } : {}) })),
    ...files.map((file) => ({ insert: `@${file} `, label: `@${file}` })),
  ].slice(0, MAX_COMPLETION_ITEMS);
}

export function composerKey(
  event: Pick<KeyboardEvent, 'key' | 'keyCode' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
  composing: boolean,
) {
  if (composing || event.keyCode === 229 || event.altKey || (event.ctrlKey && event.metaKey)) return 'ignore';
  if (event.ctrlKey || event.metaKey) return event.key !== 'Enter' ? 'ignore' : event.shiftKey ? 'people' : 'primary';
  return event.shiftKey ? 'ignore' : 'plain';
}
