import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The native planner discovers resources even on first plan. Give it an isolated
// empty state, fake credentials and narrowly simulated discovery, never live APIs.
export const plan = (settings) => {
  const root = mkdtempSync(join(tmpdir(), 'po-ec2-plan-'));
  try {
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    const audit = join(root, 'audit');
    mkdirSync(home);
    mkdirSync(bin);
    writeFileSync(join(bin, 'ssh'), '#!/bin/sh\necho DENIED >> "$PO_OFFLINE_AUDIT"\nexit 99\n', { mode: 0o700 });
    for (const file of ['alchemy.run.ts', 'package.json']) cpSync(join(projectDir, file), join(root, file));
    symlinkSync(join(projectDir, 'node_modules'), join(root, 'node_modules'), 'dir');
    const allowed = Object.fromEntries(Object.entries(settings).filter(([key]) => key.startsWith('PO_EC2_')));
    const result = spawnSync(
      process.execPath,
      [
        '--require',
        join(projectDir, 'scripts/offline.cjs'),
        join(projectDir, 'node_modules/alchemy/bin/cli.js'),
        'plan',
        '--no-input',
        '--detailed',
        '--stage',
        'offline',
      ],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 60000,
        env: {
          ...allowed,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          PO_OFFLINE_AUDIT: audit,
          ALCHEMY_TELEMETRY_DISABLED: '1',
          AWS_ACCESS_KEY_ID: 'offline-fixture',
          AWS_SECRET_ACCESS_KEY: 'offline-fixture',
          AWS_ACCOUNT_ID: '111111111111',
          AWS_REGION: 'us-east-1',
        },
      },
    );
    const requests = existsSync(audit) ? readFileSync(audit, 'utf8') : '';
    const denied = requests.includes('DENIED');
    return {
      status: denied ? 1 : result.status,
      error: result.error,
      output: result.stdout + result.stderr + (denied ? `Forbidden request blocked:\n${requests}` : ''),
      audit: requests,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = plan(process.env);
  process.stdout.write('Offline fixture plan: empty account discovery, not cloud validation.\n' + result.output);
  if (result.error) process.stderr.write(`${result.error.message}\n`);
  process.exitCode = result.status ?? 1;
}
