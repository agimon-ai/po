import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { extractAgentsAppend, findAgentsMdInParents, sanitizeAgentsContent } from '../agents-md.js';
import { nodeHost } from './node-host.js';

describe('sanitizeAgentsContent', () => {
  test('rewrites ~/.pi to ~/.claude', () => {
    expect(sanitizeAgentsContent('logs in ~/.pi/agent/foo.log')).toBe('logs in ~/.claude/agent/foo.log');
  });

  test('rewrites relative .pi/ dirs to .claude/', () => {
    expect(sanitizeAgentsContent('see .pi/claude-bridge.json')).toBe('see .claude/claude-bridge.json');
    expect(sanitizeAgentsContent("in '.pi/config' file")).toBe("in '.claude/config' file");
  });

  test('rewrites the bare word pi but not words containing it', () => {
    expect(sanitizeAgentsContent('run pi to start')).toBe('run environment to start');
    expect(sanitizeAgentsContent('pin and compile')).toBe('pin and compile');
    expect(sanitizeAgentsContent('spin and pixel')).toBe('spin and pixel');
  });

  test('rewrites a standalone .pi dotdir to .claude', () => {
    expect(sanitizeAgentsContent('the .pi dir')).toBe('the .claude dir');
    expect(sanitizeAgentsContent('see .pi done')).toBe('see .claude done');
  });

  test('rewrites .pi consistently across path shapes and case', () => {
    expect(sanitizeAgentsContent('~/.pi/agent')).toBe('~/.claude/agent');
    expect(sanitizeAgentsContent('.pi/claude-bridge.json')).toBe('.claude/claude-bridge.json');
    expect(sanitizeAgentsContent('x.pi')).toBe('x.claude');
    expect(sanitizeAgentsContent('run PI now')).toBe('run environment now');
  });
});

describe('findAgentsMdInParents', () => {
  test('finds AGENTS.md walking up from a nested dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'cb-agents-'));
    try {
      writeFileSync(join(root, 'AGENTS.md'), '# notes');
      const nested = join(root, 'a', 'b');
      // findAgentsMdInParents only reads; the nested dir need not exist on disk
      expect(findAgentsMdInParents(nested, nodeHost)).toBe(join(root, 'AGENTS.md'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('extractAgentsAppend', () => {
  test('wraps sanitized content under a CLAUDE.md heading', () => {
    const root = mkdtempSync(join(tmpdir(), 'cb-agents-'));
    const prevCwd = process.cwd();
    try {
      writeFileSync(join(root, 'AGENTS.md'), 'Config lives in .pi/agent.');
      process.chdir(root);
      expect(extractAgentsAppend(nodeHost)).toBe('# CLAUDE.md\n\nConfig lives in .claude/agent.');
    } finally {
      process.chdir(prevCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('returns undefined for an empty AGENTS.md', () => {
    const root = mkdtempSync(join(tmpdir(), 'cb-agents-'));
    const prevCwd = process.cwd();
    try {
      writeFileSync(join(root, 'AGENTS.md'), '   \n  ');
      process.chdir(root);
      expect(extractAgentsAppend(nodeHost)).toBeUndefined();
    } finally {
      process.chdir(prevCwd);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
