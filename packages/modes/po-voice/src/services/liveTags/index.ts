import { truncateUtf8Head, truncateUtf8HeadTail } from '../liveSessionContext';

/** Live reads the work as a stream of short tags, one for each event. It decides itself when to speak about them. */

/** A page in this many bytes travels in one piece. More of it helps nobody who is speaking. */
const PAGE_BYTES = 300;
/** Reports of the main agent keep both ends, because the newest words are last. */
const REPORT_BYTES = 800;

const STILL_CHARACTERS = 160;

/** Where the work of Fast is: its newest step on the screen, and the part of the plan that it belongs to. */
export interface WorkNews {
  readonly did: string;
  readonly step?: string;
  readonly task?: string;
}

const escape = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const flat = (text: string): string => text.replace(/\s+/gu, ' ').trim();

/** Text from a screen or a model is data. Escaped, it can neither close a tag nor add one. */
function tag(name: string, props: Readonly<Record<string, string | number | undefined>>, body: string): string {
  const attributes = Object.entries(props)
    .flatMap(([key, value]) =>
      value === undefined || value === '' ? [] : [' ' + key + '="' + escape(flat(String(value))) + '"'],
    )
    .join('');
  return '<' + name + attributes + (body ? '>' + escape(body) + '</' + name + '>' : '/>');
}

const page = (text: string): string => truncateUtf8Head(flat(text), PAGE_BYTES).text;

/** What is on the screen now. It asks for no words, and it never carries the line that waits: Live then says that line on a
 * page that is only on the way. */
export const screenTag = (
  props: { readonly window?: string; readonly step?: string; readonly did?: string },
  shown: string,
): string => tag('screen', { window: props.window, step: props.step, did: props.did }, page(shown));

/** Something to say now. say: a line of the plan. ask: a question to the person. Neither: the words are up to Live. */
export const cueTag = (
  props: { readonly step?: string; readonly page?: string; readonly say?: string; readonly ask?: string },
  shown = '',
): string => tag('cue', { step: props.step, page: props.page, say: props.say, ask: props.ask }, page(shown));

/** Words for a silence while the work goes on. Live follows a cue with words far better than a bare status. */
export const stillTag = ({ step, task, did }: WorkNews): string =>
  cueTag({
    step,
    say:
      'Tell the person in a few words that the work goes on, and where it is now.' +
      (task ? ' Working on: ' + flat(task).slice(0, STILL_CHARACTERS) + '.' : '') +
      ' Last: ' +
      flat(did).slice(0, STILL_CHARACTERS) +
      '.',
  });

/** How the work itself stands. */
export const workTag = (
  props: { readonly state: string; readonly by?: string; readonly seconds?: number },
  text = '',
): string =>
  tag(
    'work',
    { state: props.state, by: props.by, seconds: props.seconds },
    truncateUtf8HeadTail(flat(text), REPORT_BYTES).text,
  );
