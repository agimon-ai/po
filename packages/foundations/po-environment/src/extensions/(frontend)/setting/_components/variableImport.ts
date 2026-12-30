import { variableNameIssue } from '../../../../constants/environmentVariables';
import type { EnvironmentVariables } from '../../../../types/environmentSettings';

export type Variable = EnvironmentVariables['variables'][number];
export type VariableIssue = 'invalid' | 'reserved' | 'duplicate' | 'value' | 'size';

export function tooLarge(variables: Variable[]) {
  const encoder = new TextEncoder();
  return (
    variables.length > 256 ||
    variables.reduce((size, v) => size + v.name.length + encoder.encode(v.value).length + 2, 0) > 65536
  );
}

export function checkVariable({ name, value }: Variable, others: Variable[]): VariableIssue | undefined {
  const issue = variableNameIssue(name);
  if (issue) return issue;
  if (others.some((other) => other.name.toUpperCase() === name.toUpperCase())) return 'duplicate';
  if (value.length > 8192 || value.includes('\0')) return 'value';
  return undefined;
}

/** One literal assignment per line. Never evaluate commands or expand references. */
export function parseVariables(
  text: string,
  current: Variable[],
): { issue: VariableIssue; line?: number } | { preview: Variable[]; variables: Variable[] } {
  if (text.length > 131072) return { issue: 'size' };
  const preview: Variable[] = [];
  const merged = new Map(current.map((item) => [item.name.toUpperCase(), item]));
  for (const [index, raw] of text.split(/\r\n?|\n/u).entries()) {
    const input = raw.trim();
    if (!input || input.startsWith('#')) continue;
    const line = index + 1;
    const split = input.indexOf('=');
    if (split < 1) return { issue: 'invalid', line };
    const name = input
      .slice(0, split)
      .trim()
      .replace(/^export\s+/u, '');
    const source = input.slice(split + 1).trim();
    let value = source.split('#', 1)[0]!.trimEnd();
    if (source.startsWith('"') || source.startsWith("'")) {
      const end = source.indexOf(source[0]!, 1);
      const tail = source.slice(end + 1).trim();
      if (end < 1 || (tail && !tail.startsWith('#'))) return { issue: 'invalid', line };
      value = source.slice(1, end);
    }
    const item = { name, value };
    const issue = checkVariable(item, preview);
    if (issue) return { issue, line };
    preview.push(item);
    merged.set(name.toUpperCase(), item);
    if (merged.size > 256) return { issue: 'size' };
  }
  const variables = [...merged.values()];
  return tooLarge(variables) ? { issue: 'size' } : { preview, variables };
}
