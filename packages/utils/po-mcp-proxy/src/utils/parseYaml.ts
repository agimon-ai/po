import { parseDocument } from 'yaml';

export function parseYaml(text: string): unknown {
  const document = parseDocument(text, { resolveKnownTags: false });
  const issue = document.errors[0] ?? document.warnings[0];
  if (issue) throw issue;
  return document.toJS();
}
