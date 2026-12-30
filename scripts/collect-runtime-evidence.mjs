#!/usr/bin/env node
// Run from a built checkout: node scripts/collect-runtime-evidence.mjs <new-report.json>
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const output = process.argv[2];
if (!output || fs.existsSync(output)) throw new Error('Provide a new JSON report path.');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runtime-proof-'));
const report = { capturedAt: new Date().toISOString(), node: process.version, suites: {} };

function run(name, cwd, args, env, collect) {
  const start = performance.now();
  const result = spawnSync('pnpm', ['exec', ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
  const suite = { durationMs: Math.round(performance.now() - start), exitCode: result.status };
  report.suites[name] = suite;
  try {
    suite.evidence = collect();
  } catch (error) {
    console.error(name, error.message);
    suite.missingEvidence = true;
  }
  if (result.status !== 0 || suite.missingEvidence) process.exitCode = 1;
}

function read(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function browser(name, cwd, spec, attachment) {
  const file = path.join(temp, name + '.json');
  run(
    name,
    cwd,
    [
      'playwright',
      'test',
      ...spec,
      '--workers=1',
      '--retries=0',
      '--reporter=list,json',
      '--output',
      path.join(temp, name),
    ],
    { PLAYWRIGHT_JSON_OUTPUT_FILE: file },
    () => {
      const { suites, stats } = read(file);
      function results(suite) {
        return [
          ...(suite.suites ?? []).flatMap(results),
          ...suite.specs.flatMap((spec) => spec.tests.flatMap((test) => test.results)),
        ];
      }
      const body = suites
        .flatMap(results)
        .filter((result) => result.status === 'passed')
        .flatMap((result) => result.attachments)
        .find((item) => item.name === attachment)?.body;
      if (!body) throw new Error('Missing ' + attachment);
      return { stats, samples: JSON.parse(Buffer.from(body, 'base64').toString()) };
    },
  );
}

try {
  const memory = path.join(temp, 'memory.json');
  run(
    'memory',
    'packages/core/po-core',
    ['vitest', 'run', '--config', 'vitest.memory.config.ts', '-t', 'retention|scale: 100 SQLite'],
    { PO_MEMORY_SCALE_REPORT: memory },
    () => read(memory),
  );
  const soak = path.join(temp, 'soak.json');
  run(
    'webSoak',
    'packages/clients/po-web',
    ['vitest', 'run', '--config', 'tests/soak/vitest.config.ts', 'tests/soak/workload.test.ts'],
    { PO_WEB_SOAK_REPORT_PATH: soak },
    () => read(soak),
  );
  browser('sessions', 'packages/clients/po-web', ['sessionPerformance.spec.ts'], 'session-switch-latencies');
  if (fs.existsSync('internal/apps/desktop')) {
    browser(
      'desktop',
      'internal/apps/desktop',
      ['desktop.spec.ts', '-g', 'stamps each startup stage'],
      'startup-stamps.json',
    );
  }
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
