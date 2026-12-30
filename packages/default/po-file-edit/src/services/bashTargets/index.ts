import type { Path } from 'effect';

/**
 * The files a bash command names as its own outputs, read from the command text.
 *
 * Knowingly partial: a script the command runs can write files its text never
 * names, and the git comparison catches those instead. What this does find is
 * read before the command runs, so it gets a real baseline and a real diff.
 *
 * ponytail: a hand-rolled tokenizer, not a shell. Heredoc bodies, functions and
 * nested quoting are read as plain words; a wrong guess costs one file read,
 * because an unchanged file is never recorded. Upgrade to a real parser only if
 * a missed target is reported.
 */

interface Token {
  op: boolean;
  value: string;
}

const SEPARATOR = ';';
/** `>&2` and `2>&1` duplicate a descriptor and name no file. */
const DUPLICATE = '>&';
/** Words a shell would expand: what they name is unknowable from the text. */
const EXPANDS = /[$`*?{}()<>]/u;
const WRITE_ARGUMENTS = new Set(['tee', 'touch', 'rm', 'truncate']);
const WRITE_DESTINATION = new Set(['cp', 'mv', 'install']);

function tokens(command: string): Token[] {
  const out: Token[] = [];
  let word = '';
  let started = false;
  let quote: string | undefined;
  const flush = () => {
    if (started) out.push({ op: false, value: word });
    word = '';
    started = false;
  };
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index]!;
    const next = command[index + 1];
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else if (character === '\\' && quote === '"' && next !== undefined) word += command[++index];
      else word += character;
    } else if (character === "'" || character === '"') {
      quote = character;
      started = true;
    } else if (character === '\\' && next !== undefined) {
      word += command[++index];
      started = true;
    } else if (character === '&' && next === '>') {
      flush();
      word = '&';
      started = true;
    } else if (character === '>') {
      // A bare descriptor right before it belongs to the operator: 2>, &>.
      const prefix = started && /^(?:\d|&)$/u.test(word) ? word : '';
      if (prefix) {
        word = '';
        started = false;
      } else flush();
      let operator = `${prefix}>`;
      if (command[index + 1] === '>') operator += command[++index];
      if (command[index + 1] === '&') {
        while (/[&\d-]/u.test(command[index + 1] ?? '')) index += 1;
        operator = DUPLICATE;
      }
      out.push({ op: true, value: operator });
    } else if (character === ';' || character === '|' || character === '&' || character === '\n') {
      flush();
      if ((character === '&' || character === '|') && (next === character || next === '&')) index += 1;
      out.push({ op: true, value: SEPARATOR });
    } else if (/\s/u.test(character)) flush();
    else {
      word += character;
      started = true;
    }
  }
  flush();
  return out;
}

/** The targets one simple command writes through its arguments. */
function argumentTargets(path: Path.Path, words: readonly string[]): string[] {
  const start = words.findIndex((word) => !/^\w+=/u.test(word));
  if (start === -1) return [];
  const program = path.basename(words[start]!);
  const rest = words.slice(start + 1);
  const operands = rest.filter((word) => word !== '' && !word.startsWith('-'));
  if (WRITE_ARGUMENTS.has(program)) return operands;
  if (WRITE_DESTINATION.has(program)) return operands.length >= 2 ? [operands.at(-1)!] : [];
  if (program === 'sed' && rest.some((word) => word.startsWith('-i') || word === '--in-place')) {
    // The script is the first operand, unless -e or -f gave it as an option's value.
    if (!rest.some((word) => word === '-e' || word === '-f')) return operands.slice(1);
    return rest.filter(
      (word, index) => word !== '' && !word.startsWith('-') && rest[index - 1] !== '-e' && rest[index - 1] !== '-f',
    );
  }
  if (program === 'git' && (operands[0] === 'checkout' || operands[0] === 'restore')) {
    const separator = rest.indexOf('--');
    if (separator !== -1) return rest.slice(separator + 1);
    return operands[0] === 'restore' ? operands.slice(1) : [];
  }
  return [];
}

/** Absolute paths of the files `command`, run in `cwd`, names as outputs. */
export function bashTargets(path: Path.Path, command: string, cwd: string): string[] {
  const named = new Set<string>();
  const add = (word: string) => {
    if (word === '' || word.startsWith('-') || word.startsWith('~') || EXPANDS.test(word)) return;
    if (word.startsWith('/dev/')) return;
    named.add(path.resolve(cwd, word));
  };
  let words: string[] = [];
  const list = tokens(command);
  for (let index = 0; index < list.length; index += 1) {
    const token = list[index]!;
    if (!token.op) words.push(token.value);
    else if (token.value === SEPARATOR) {
      argumentTargets(path, words).forEach(add);
      words = [];
    } else if (token.value !== DUPLICATE && list[index + 1]?.op === false) add(list[++index]!.value);
  }
  argumentTargets(path, words).forEach(add);
  return [...named];
}
