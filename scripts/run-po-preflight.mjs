#!/usr/bin/env node
/**
 * Deterministic zero-network po-lint preflight runner.
 *
 * Usage:
 *   node scripts/run-po-preflight.mjs --check [files...]
 *
 * Enforces deterministic architectural and documentation preflight rules
 * without making network or model calls. In --check mode with no explicit
 * files, it also self-verifies against built-in valid and known-invalid
 * fixtures to guarantee the ruleset is active.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import { checkNodeDi, pluginsBuilt, runtimeTargets } from './check-node-di-boundary.mjs';
const ROOT = process.cwd();

export const DETERMINISTIC_RULES = [
  {
    id: 'po-no-em-dash',
    description: 'Disallow em dashes in docs, scripts, and prompts.',
    appliesTo: (filePath) => /\.(?:md|mjs|ts|tsx)$/u.test(filePath) && !filePath.includes('node_modules'),
    check: (content) => {
      const violations = [];
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].includes('\u2014')) {
          violations.push({ line: i + 1, message: 'Em dash (\u2014) is disallowed by repository policy.' });
        }
      }
      return violations;
    },
  },
  {
    id: 'po-no-ambient-runtime-env',
    description: 'Disallow ambient process reads in runtime files.',
    appliesTo: (file) =>
      /^(?:packages|layers)\/[^/]+\/[^/]+\/(?:src\/.*|[^/]+)\.tsx?$/u.test(file) &&
      !/(?:\/src\/(?:cli|bin)\/|\/(?:cli|sync)\.ts$|\.(?:test|edge|spec)\.tsx?$)/u.test(file),
    check(content) {
      const source = content.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, (comment) => comment.replace(/[^\n]/gu, ' '));
      return source
        .split('\n')
        .flatMap((line, i) =>
          /\bprocess\s*(?:\.|\[)/u.test(line)
            ? [{ line: i + 1, message: 'Use injected host services instead of ambient process.' }]
            : [],
        );
    },
  },
  {
    id: 'po-assistant-terminology',
    description: 'Use "assistant" instead of "bot" in docs and prompts (except allowlisted external terms).',
    appliesTo: (filePath) => filePath.startsWith('docs/') && filePath.endsWith('.md'),
    check: (content) => {
      const violations = [];
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const sanitized = lines[i]
          .replace(/\bDependabot\b/giu, '')
          .replace(/\banti-bot\b/giu, '')
          .replace(/\bbot_idle\b/gu, '');
        if (/\bbots?\b/iu.test(sanitized)) {
          violations.push({ line: i + 1, message: 'Use "assistant" instead of "bot" in documentation.' });
        }
      }
      return violations;
    },
  },
];

export function checkContent(filePath, content) {
  const normalized = filePath.replace(/\\/gu, '/');
  const findings = [];
  for (const rule of DETERMINISTIC_RULES) {
    if (!rule.appliesTo(normalized)) continue;
    const hits = rule.check(content);
    for (const hit of hits) {
      findings.push({
        file: normalized,
        rule: rule.id,
        line: hit.line,
        message: hit.message,
      });
    }
  }
  return findings;
}

export function runFixtureSelfCheck() {
  const validDoc = checkContent('docs/example.md', '# Valid Doc\n\nAn assistant runs deterministic checks.\n');
  const invalidEmDash = checkContent('docs/example.md', '# Bad Doc\n\nThis has an em dash \u2014 here.\n');
  const invalidBot = checkContent('docs/example.md', '# Bad Doc\n\nThe bot runs tasks.\n');
  const invalidEnv = checkContent(
    'packages/core/po-example/src/service.ts',
    'export const key = process.env.SECRET_KEY;\n',
  );

  const errors = [];
  if (validDoc.length !== 0) errors.push('Expected valid fixture to pass with 0 findings.');
  if (!invalidEmDash.some((f) => f.rule === 'po-no-em-dash')) errors.push('Expected em-dash fixture to be rejected.');
  if (!invalidBot.some((f) => f.rule === 'po-assistant-terminology'))
    errors.push('Expected bot terminology fixture to be rejected.');
  if (!invalidEnv.some((f) => f.rule === 'po-no-ambient-runtime-env'))
    errors.push('Expected ambient process.env fixture to be rejected.');
  return { ok: errors.length === 0, errors };
}

export function collectDefaultTargets(runtime = runtimeTargets()) {
  const targets = [];
  const docsDir = path.join(ROOT, 'docs');
  if (fs.existsSync(docsDir)) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.md')) targets.push(path.relative(ROOT, full));
      }
    };
    walk(docsDir);
  }
  if (fs.existsSync(path.join(ROOT, 'README.md'))) targets.push('README.md');
  return [...targets, ...runtime].sort();
}

async function main() {
  const args = process.argv.slice(2);
  const checkFlag = args.includes('--check');
  const explicitFiles = args.filter((a) => !a.startsWith('-'));

  const selfCheck = runFixtureSelfCheck();
  if (!selfCheck.ok) {
    console.error('po-preflight fixture self-check failed:');
    for (const err of selfCheck.errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  const runtime = explicitFiles.length ? [] : runtimeTargets();
  const targets = explicitFiles.length ? explicitFiles : collectDefaultTargets(runtime);
  const findings = [];
  for (const rel of targets) {
    // Default runtime checks belong to the compiled AST rules, not line-based heuristics.
    if (!explicitFiles.length && !rel.endsWith('.md')) continue;
    const full = path.resolve(ROOT, rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    const content = fs.readFileSync(full, 'utf8');
    findings.push(...checkContent(path.relative(ROOT, full), content));
  }

  if (findings.length > 0) {
    console.error(`po-preflight found ${findings.length} violation(s):`);
    for (const f of findings) {
      console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.message}`);
    }
    if (checkFlag) process.exit(1);
  }

  console.log('Preflight: docs and fixtures passed.');
  if (runtime.length && pluginsBuilt()) await checkNodeDi(runtime);
  else if (runtime.length) console.log('Runtime AST checks deferred to lint:di after build.');
}

if (import.meta.main) await main();
