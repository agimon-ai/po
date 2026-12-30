/**
 * Line-level edits of the Global settings YAML document for the structured form. Only the form's
 * own fields are touched (person.name, voice.language, modes); every other line, including other
 * portable keys and comments, is kept verbatim. Mirrors po-web's helper of the same name.
 */
export type GlobalSettingsForm = { name: string; language: string; modes: string[] };

const topKey = /^([A-Za-z_][\w-]*):(.*)$/;

function stripComment(value: string): string {
  return value.replace(/\s+#.*$/, '').trim();
}

function unquote(value: string): string {
  const text = stripComment(value);
  if (text.length >= 2 && (text[0] === '"' || text[0] === "'") && text.at(-1) === text[0]) {
    if (text[0] === "'") return text.slice(1, -1).replaceAll("''", "'");
    try {
      return JSON.parse(text) as string;
    } catch {
      return text.slice(1, -1);
    }
  }
  return text;
}

/** Plain when safe, otherwise a JSON string, which is a valid YAML double-quoted scalar. */
function scalar(value: string): string {
  return /^[A-Za-z][\w .@-]*$/.test(value) && !/\s$/.test(value) && !/^(true|false|yes|no|on|off|null)$/i.test(value)
    ? value
    : JSON.stringify(value);
}

function splitFlow(body: string): string[] {
  return body
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/** [start, end) of a top-level key's block, header line included. */
function block(lines: string[], key: string): [number, number] | undefined {
  const start = lines.findIndex((line) => topKey.exec(line)?.[1] === key);
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && (lines[end] === '' || /^[\s#]/.test(lines[end]!))) end++;
  // Trailing blank lines and comments belong to whatever follows.
  while (end > start + 1 && !/^\s+\S/.test(lines[end - 1]!.replace(/^\s+#.*$/, ''))) end--;
  return [start, end];
}

function inline(lines: string[], range: [number, number]): string {
  return stripComment(topKey.exec(lines[range[0]]!)?.[2] ?? '');
}

function readNested(lines: string[], parent: string, child: string): string {
  const range = block(lines, parent);
  if (!range) return '';
  const value = inline(lines, range);
  if (value.startsWith('{') && value.endsWith('}')) {
    for (const entry of splitFlow(value.slice(1, -1))) {
      const [key, ...rest] = entry.split(':');
      if (key?.trim() === child) return unquote(rest.join(':'));
    }
    return '';
  }
  for (let index = range[0] + 1; index < range[1]; index++) {
    const match = /^(\s+)([\w-]+):(.*)$/.exec(lines[index]!);
    if (match?.[2] === child) return unquote(match[3]!);
  }
  return '';
}

export function readGlobalSettingsForm(yaml: string): GlobalSettingsForm {
  const lines = yaml.split('\n');
  const range = block(lines, 'modes');
  let modes: string[] = [];
  if (range) {
    const value = inline(lines, range);
    if (value.startsWith('[') && value.endsWith(']')) modes = splitFlow(value.slice(1, -1)).map(unquote);
    else
      for (let index = range[0] + 1; index < range[1]; index++) {
        const match = /^\s*-\s+(.*)$/.exec(lines[index]!);
        if (match) modes.push(unquote(match[1]!));
      }
  }
  return { name: readNested(lines, 'person', 'name'), language: readNested(lines, 'voice', 'language'), modes };
}

function finish(lines: string[]): string {
  const text = lines.join('\n');
  return text.trim() === '' ? '' : text;
}

function append(lines: string[], added: string[]): string[] {
  const body = [...lines];
  while (body.length > 0 && body.at(-1) === '') body.pop();
  return [...body, ...added, ''];
}

/** Sets (or removes, when empty) one nested scalar such as person.name. */
export function setGlobalSettingsField(yaml: string, parent: 'person' | 'voice', child: string, value: string): string {
  const lines = yaml.split('\n');
  const range = block(lines, parent);
  const entry = `  ${child}: ${scalar(value)}`;
  if (!range) return value ? finish(append(lines, [`${parent}:`, entry])) : yaml;
  const head = inline(lines, range);
  if (head.startsWith('{') && head.endsWith('}')) {
    const entries = splitFlow(head.slice(1, -1)).filter((item) => item.split(':')[0]?.trim() !== child);
    if (value) entries.push(`${child}: ${scalar(value)}`);
    lines.splice(range[0], 1, entries.length ? `${parent}: {${entries.join(', ')}}` : `${parent}: {}`);
    return finish(lines);
  }
  let indent = '  ';
  for (let index = range[0] + 1; index < range[1]; index++) {
    const match = /^(\s+)([\w-]+):(.*)$/.exec(lines[index]!);
    if (!match) continue;
    indent = match[1]!;
    if (match[2] !== child) continue;
    if (value) lines[index] = `${indent}${child}: ${scalar(value)}`;
    else {
      lines.splice(index, 1);
      const rest = lines.slice(range[0] + 1, range[1] - 1).some((line) => /^\s+\S/.test(line));
      if (!rest && !head) lines.splice(range[0], 1);
    }
    return finish(lines);
  }
  if (!value) return yaml;
  if (head) return yaml; // A scalar or alias we do not own; the YAML editor is the place to change it.
  lines.splice(range[0] + 1, 0, `${indent}${child}: ${scalar(value)}`);
  return finish(lines);
}

/** Replaces the modes list with a flow sequence, keeping its position in the document. */
export function setGlobalSettingsModes(yaml: string, modes: readonly string[]): string {
  const lines = yaml.split('\n');
  const range = block(lines, 'modes');
  const line = `modes: [${modes.map(scalar).join(', ')}]`;
  if (!range) return finish(append(lines, [line]));
  // A modes mapping (per-mode settings) is not a list the form owns; only the YAML editor changes it.
  const head = inline(lines, range);
  const listed = head.startsWith('[') || lines.slice(range[0] + 1, range[1]).some((entry) => /^\s*-\s/.test(entry));
  if (!listed && (head !== '' || lines.slice(range[0] + 1, range[1]).some((entry) => /^\s+[\w-]+:/.test(entry))))
    return yaml;
  lines.splice(range[0], range[1] - range[0], line);
  return finish(lines);
}

/** Whether the form may own `modes`: absent, or already a list rather than a per-mode mapping. */
export function globalModesEditable(yaml: string): boolean {
  return setGlobalSettingsModes(yaml, ['plan']) !== yaml || readGlobalSettingsForm(yaml).modes.join() === 'plan';
}
