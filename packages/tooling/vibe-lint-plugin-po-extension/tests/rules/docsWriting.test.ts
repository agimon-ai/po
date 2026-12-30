import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  docsGroundedClaims,
  docsNoAiSlop,
  docsNoEmDash,
  docsNoOpaqueInternals,
  docsNoPrematureFeatureDumps,
  docsPlainLanguage,
  poExtensionPlugin,
} from '../../src/index.js';

const tempDirs: string[] = [];

function makeTempFile(name: string, content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-docs-lint-'));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('docs writing lint rules', () => {
  it('registers all six docs writing rules on the po-extension plugin', () => {
    expect(poExtensionPlugin.rules['docs-no-em-dash']).toBe(docsNoEmDash);
    expect(poExtensionPlugin.rules['docs-no-ai-slop']).toBe(docsNoAiSlop);
    expect(poExtensionPlugin.rules['docs-plain-language']).toBe(docsPlainLanguage);
    expect(poExtensionPlugin.rules['docs-no-opaque-internals']).toBe(docsNoOpaqueInternals);
    expect(poExtensionPlugin.rules['docs-no-premature-feature-dumps']).toBe(docsNoPrematureFeatureDumps);
    expect(poExtensionPlugin.rules['docs-grounded-claims']).toBe(docsGroundedClaims);
  });

  it('docs-no-em-dash rejects em dashes in markdown with line numbers', () => {
    const bad = makeTempFile('guide.md', '# Guide\n\nClean line.\nBad line \u2014 here.\n');
    const finding = docsNoEmDash.check?.(bad, path.dirname(bad));
    expect(finding).toContain('line 4');
  });

  it('docs-no-em-dash passes clean markdown and ignores non-markdown files', () => {
    const clean = makeTempFile('guide.md', '# Guide\n\nPlain prose with colons: clear and direct.\n');
    expect(docsNoEmDash.check?.(clean, path.dirname(clean))).toBeNull();

    const nonMarkdown = makeTempFile('notes.txt', 'Has an em dash \u2014 here.');
    expect(docsNoEmDash.check?.(nonMarkdown, path.dirname(nonMarkdown))).toBeNull();
  });

  it('editorial docs rules include pass and fail examples', () => {
    for (const rule of [
      docsNoAiSlop,
      docsPlainLanguage,
      docsNoOpaqueInternals,
      docsNoPrematureFeatureDumps,
      docsGroundedClaims,
    ]) {
      expect(rule.rule.length).toBeGreaterThan(20);
      expect(rule.passExamples?.length).toBeGreaterThan(0);
      expect(rule.failExamples?.length).toBeGreaterThan(0);
    }
  });
});
