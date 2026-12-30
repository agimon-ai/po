import { describe, expect, it } from 'vitest';

import {
  boundedDiff,
  fileHash,
  IMPROVEMENT_DIFF_LIMIT_BYTES,
  redactSecrets,
  resolveImprovementLocation,
  unifiedDiff,
  validateImprovementContent,
} from '../../../src/services/improvementValidator';

describe('improvement validator', () => {
  it('confines targets to the allowlist and their own paths', () => {
    expect(resolveImprovementLocation('config', undefined)).toEqual({
      target: 'config',
      path: '.po/config.yaml',
      writer: 'po-config',
    });
    expect(resolveImprovementLocation('skill', '.po/skills/review/SKILL.md').writer).toBe('fs');
    expect(() => resolveImprovementLocation('profiles', '.po/profiles.yaml')).toThrow('profileAdmin');
    expect(() => resolveImprovementLocation('model-guidance', '.po/agents/rhea/SOUL.md')).toThrow();
    expect(() => resolveImprovementLocation('nope', 'x')).toThrow('Unknown target');
    expect(() => resolveImprovementLocation('config', '.po/other.yaml')).toThrow('always writes');
    for (const path of [
      '../AGENTS.md',
      '/etc/AGENTS.md',
      '.po/skills/../../AGENTS.md',
      '.po//x/SKILL.md',
      'C:/AGENTS.md',
    ])
      expect(() => resolveImprovementLocation('skill', path)).toThrow();
    // Targets never overlap: a skill path is not a prompt template.
    expect(() => resolveImprovementLocation('prompt-template', '.po/skills/a/SKILL.md')).toThrow('only writes');
    expect(() => resolveImprovementLocation('mcp-config', '.po/tools/design/.mcp.json')).not.toThrow();
  });

  it('rejects invalid YAML, JSON and config before any card', () => {
    const presets = resolveImprovementLocation('presets', undefined);
    expect(() => validateImprovementContent(presets, 'preset: [unclosed')).toThrow('invalid');
    expect(() => validateImprovementContent(resolveImprovementLocation('mcp-config', '.mcp.json'), '{')).toThrow(
      'invalid',
    );
    const config = resolveImprovementLocation('config', undefined);
    expect(() => validateImprovementContent(config, 'editor: 5\n')).toThrow('invalid');
    expect(validateImprovementContent(config, '')).toBe('');
    expect(() => validateImprovementContent(config, 42)).toThrow('whole proposed file');
  });

  it('hashes like PoConfigLayer.hash and diffs with context', () => {
    expect(fileHash('.po/config.yaml', undefined)).toBe('');
    expect(fileHash('a.md', 'x')).toBe(fileHash('a.yaml', 'x'));
    const diff = unifiedDiff('a.md', 'one\ntwo\nthree\n', 'one\n2\nthree\n');
    expect(diff).toBe('--- a/a.md\n+++ b/a.md\n@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n');
    expect(unifiedDiff('a.md', undefined, 'new\n')).toContain('--- /dev/null');
  });

  it('redacts literal mcp secrets but keeps env references, and refuses oversize diffs', () => {
    expect(redactSecrets('"apiKey": "sk-123", "token": "${TOKEN}"')).toBe(
      '"apiKey": "[redacted]", "token": "${TOKEN}"',
    );
    const mcp = resolveImprovementLocation('mcp-config', '.mcp.json');
    expect(boundedDiff(mcp, undefined, '{"password": "hunter2"}\n')).not.toContain('hunter2');
    const guide = resolveImprovementLocation('model-guidance', 'AGENTS.md');
    expect(() => boundedDiff(guide, 'a\n', 'a\n')).toThrow('does not change');
    const big = Array.from({ length: 2000 }, (_, index) => `line ${String(index)} ${'x'.repeat(30)}`).join('\n');
    expect(big.length).toBeGreaterThan(IMPROVEMENT_DIFF_LIMIT_BYTES);
    expect(() => boundedDiff(guide, undefined, big)).toThrow('over 60 KB');
  });
});
