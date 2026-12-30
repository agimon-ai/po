/**
 * Shell-quoting helpers for safely interpolating values into shell command strings.
 *
 * DESIGN PATTERNS:
 * - Pure functions with no side effects
 * - Context-aware escaping driven by the surrounding quote character
 *
 * AVOID:
 * - String.prototype.replace with a value as the replacement string: its replacement
 *   patterns ($&, $1, $$, ...) would corrupt any value containing `$`. Build the result
 *   with slice/concat or a function replacer instead.
 */

/**
 * Escape a string for safe use as a single-quoted shell argument.
 *
 * Wraps the value in single quotes and neutralises embedded single quotes via the
 * quote-break-escape-requote pattern (`'\''`).
 */
export function escapeShellArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Escape a value for safe insertion inside a double-quoted shell string (`"..."`).
 *
 * Inside double quotes only `\`, `$`, `` ` `` and `"` retain special meaning, so each is
 * backslash-escaped in a single pass. A function replacer is used so a `$` in the value is
 * never interpreted as a replacement pattern.
 */
export function escapeForDoubleQuotes(value: string): string {
  return value.replace(/[\\$`"]/g, (char) => `\\${char}`);
}

/**
 * Replace every occurrence of `placeholder` in `template` with `value`, escaping the value
 * for the shell-quoting context of the character immediately preceding the placeholder:
 *
 * - preceded by `"`  -> escape for a double-quoted slot (`\ $ ` ` " `)
 * - preceded by `'`  -> escape embedded single quotes (the template supplies the surrounding quotes)
 * - otherwise (bare) -> wrap the value as a single safe single-quoted token
 *
 * The result is assembled with slice/concat so `value` is never treated as a
 * String.prototype.replace replacement pattern.
 */
export function substituteShellPlaceholder(template: string, placeholder: string, value: string): string {
  let result = '';
  let searchFrom = 0;
  for (;;) {
    const index = template.indexOf(placeholder, searchFrom);
    if (index === -1) {
      return result + template.slice(searchFrom);
    }
    result += template.slice(searchFrom, index) + escapeForPrecedingQuote(value, template[index - 1]);
    searchFrom = index + placeholder.length;
  }
}

function escapeForPrecedingQuote(value: string, precedingChar: string | undefined): string {
  if (precedingChar === '"') {
    return escapeForDoubleQuotes(value);
  }
  if (precedingChar === "'") {
    return value.replace(/'/g, "'\\''");
  }
  return escapeShellArg(value);
}
