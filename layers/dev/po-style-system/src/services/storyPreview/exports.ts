import type { StoryPreviewExport } from '../../types/previewApi';

const NON_STORY_EXPORTS = new Set([
  'afterAll',
  'afterEach',
  'argTypes',
  'beforeAll',
  'beforeEach',
  'component',
  'decorators',
  'excludeStories',
  'globals',
  'includeStories',
  'loaders',
  'meta',
  'parameters',
  'render',
  'tags',
]);

function stripComments(source: string): string {
  let output = '';
  let quote: "'" | '"' | '`' | undefined;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    const next = source[index + 1];
    if (quote !== undefined) {
      output += character === '\n' ? '\n' : ' ';
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (character === '"' || character === "'" || character === '`') {
      quote = character;
      output += ' ';
    } else if (character === '/' && next === '/') {
      output += '  ';
      index += 2;
      while (index < source.length && source[index] !== '\n') {
        output += ' ';
        index += 1;
      }
      if (index < source.length) output += '\n';
    } else if (character === '/' && next === '*') {
      output += '  ';
      index += 2;
      while (index < source.length && !(source[index - 1] === '*' && source[index] === '/')) {
        output += source[index] === '\n' ? '\n' : ' ';
        index += 1;
      }
    } else output += character;
  }
  return output;
}

function storyLabel(source: string, clean: string, exportName: string): string | undefined {
  const escapedExport = exportName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const declaration = new RegExp(`\\bexport\\s+(?:const|let|var)\\s+${escapedExport}\\b[^=]*=\\s*\\{`, 'u');
  const match = clean.match(declaration);
  if (match === null || match.index === undefined) return undefined;
  const opening = clean.indexOf('{', match.index);
  let depth = 0;
  for (let index = opening; index < clean.length; index += 1) {
    if (clean[index] === '{') depth += 1;
    else if (clean[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        const label = source
          .slice(opening, index)
          .match(/\bname\s*:\s*(['"])(.*?)\1/u)?.[2]
          ?.trim();
        return label === '' ? undefined : label;
      }
    }
  }
  return undefined;
}

/** Extracts named CSF candidates without evaluating workspace source. */
export function extractStoryExports(source: string): readonly StoryPreviewExport[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const add = (name: string): void => {
    if (name === 'default' || NON_STORY_EXPORTS.has(name) || seen.has(name)) return;
    if (names.length >= 256 || name.length > 256) throw new Error('Story export limit exceeded.');
    seen.add(name);
    names.push(name);
  };
  const clean = stripComments(source);
  const declarations = /\bexport\s+(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gu;
  for (const match of clean.matchAll(declarations)) add(match[1]!);
  const lists = /\bexport\s*\{([^}]*)\}/gu;
  for (const match of clean.matchAll(lists)) {
    for (const item of match[1]!.split(',')) {
      const parts = item.trim().split(/\s+as\s+/u);
      const name = (parts.at(-1) ?? '').trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name)) add(name);
    }
  }
  return names.map((exportName) => {
    const label = storyLabel(source, clean, exportName);
    return label === undefined ? { exportName } : { exportName, label };
  });
}
