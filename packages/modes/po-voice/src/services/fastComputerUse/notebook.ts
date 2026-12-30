import type { ComputerControlScreen, ComputerNote } from '@agimon-ai/po-core/liveDesktop';

const MAX_NOTES = 60;
const MAX_TEXT = 160;
/** A value belongs to a name when it is listed this close to it. */
const NEAR_ROWS = 12;
const FILLER = new Set(['the', 'a', 'an', 'in', 'of', 'for', 'with', 'and', 'by', 's']);

type Element = ComputerControlScreen['elements'][number];
const plain = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
const amounts = (text: string): number[] =>
  (text.match(/\d[\d,]*(?:\.\d+)?/gu) ?? []).map((found) => Number(found.replaceAll(',', '')));
const root = (node: Element): string => node.ref.split(/[.@]/u)[0]!;
const words = (node: Element): string => (node.secure ? '' : [node.label, node.value].filter(Boolean).join(' '));

export type FastNote = ComputerNote;

export type NoteResult = { readonly note: FastNote; readonly fresh: boolean } | { readonly problem: string };

/** What was found on the screen, in a form later steps and other agents can rely on. */
export class Notebook {
  #notes: FastNote[] = [];

  get all(): readonly FastNote[] {
    return this.#notes;
  }

  clear(): void {
    this.#notes = [];
  }

  /** Notes from before a restart. They were checked when they were taken. */
  restore(notes: readonly ComputerNote[]): void {
    if (!this.#notes.length) this.#notes = notes.slice(-MAX_NOTES);
  }

  /** Keeps what the model found. The list is only a part of what it sees, so a note that the list does not show is
   * kept as well when there was a picture, and marked as not confirmed. */
  take(
    input: { readonly name: string; readonly value?: string },
    screen: ComputerControlScreen,
    picture = false,
  ): NoteResult {
    const name = input.name.trim().slice(0, MAX_TEXT);
    const wanted = plain(name);
    if (!wanted) return { problem: 'Give the name as the screen shows it.' };
    const rows = screen.elements;
    const parts = wanted.split(' ').filter((part) => !FILLER.has(part));
    const shows = (node: Element): boolean => {
      const text = plain(words(node));
      if (text.includes(wanted)) return true;
      const have = new Set(text.split(' '));
      return parts.length > 2 && parts.filter((part) => have.has(part)).length >= parts.length * 0.7;
    };
    const found = rows.flatMap((node, index) => (shows(node) ? [index] : []));
    if (!found.length && !picture)
      return { problem: 'Not noted: ' + JSON.stringify(name) + ' is not on this screen. Go on with the work.' };
    const value = input.value?.trim().slice(0, MAX_TEXT);
    const amount = value ? amounts(value)[0] : undefined;
    const shown = value ? plain(value) : '';
    const has = (node: Element): boolean =>
      (!!shown && plain(words(node)).includes(shown)) ||
      (amount !== undefined && amounts(words(node)).some((other) => other === amount));
    const beside = found.find((index) =>
      rows
        .slice(Math.max(0, index - NEAR_ROWS), index + NEAR_ROWS + 1)
        .some((node) => root(node) === root(rows[index]!) && has(node)),
    );
    const sure = found.length > 0 && (!value || beside !== undefined);
    const at = rows[beside ?? found[0] ?? 0];
    const place = at && root(at);
    const page = rows.find((node) => root(node) === place && node.role === 'AXWindow')?.label?.slice(0, MAX_TEXT);
    const note: FastNote = {
      name,
      ...(value ? { value } : {}),
      ...(page ? { page } : {}),
      ...(sure ? {} : { unconfirmed: true as const }),
    };
    const same = this.#notes.findIndex((other) => plain(other.name) === wanted);
    const before = this.#notes[same];
    // A doubtful value never replaces one that the list confirmed.
    const doubtful = note.unconfirmed && before?.value && !before.unconfirmed;
    if (before && (doubtful || !note.value || before.value === note.value)) return { note: before, fresh: false };
    if (before) this.#notes.splice(same, 1);
    this.#notes = [...this.#notes, { ...before, ...note }].slice(-MAX_NOTES);
    return { note: this.#notes.at(-1)!, fresh: true };
  }
}

export function noteLine({ name, value, unconfirmed }: FastNote): string {
  return [name, value].filter(Boolean).join(', ') + (unconfirmed ? ' (seen in the picture only)' : '');
}
