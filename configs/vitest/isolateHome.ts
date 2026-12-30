/**
 * Vitest global setup that gives every unit test run its own home directory.
 *
 * Po resolves its home through `os.homedir()` unless `PO_HOME` names another
 * one, and Pi resolves its agent directory through `PI_CODING_AGENT_DIR`. A test
 * run that inherits the developer's environment therefore reads and writes the
 * developer's real `~/.po`, `~/.pi` and registry directories, and a run started
 * inside a Po session writes into that session's home. This setup runs in the
 * Vitest main process before any worker starts, so every worker and every child
 * process a test spawns inherits the isolated values. A test that needs one of
 * these variables still sets it explicitly.
 *
 * Packages reference this file from `globalSetup` in their vitest.config.ts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOME_VARIABLES = ['HOME', 'USERPROFILE'] as const;
// Po Desktop exports these to its children: PO_DISTRIBUTION=desktop adds Computer Use to default sets,
// and PO_RMUX_BINARY overrides the packaged RMUX resolution under test. A checkout environment
// (po --environment local) exports PO_ENVIRONMENT, which moves workspace config to .po/<name>.
const CLEARED_VARIABLES = [
  'PO_HOME',
  'PI_CODING_AGENT_DIR',
  'PO_DISTRIBUTION',
  'PO_RMUX_BINARY',
  'PO_ENVIRONMENT',
] as const;

/** Points the home at a fresh directory and returns the teardown that restores it. */
export function setup(): () => void {
  const variables = [...HOME_VARIABLES, ...CLEARED_VARIABLES];
  const previous = new Map(variables.map((name) => [name, process.env[name]]));
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'po-vitest-home-'));
  // Without an identity, git probes for one on every ref write; on macOS that stalls about 5s per call.
  fs.writeFileSync(path.join(isolatedHome, '.gitconfig'), '[user]\n\tname = Po Test\n\temail = test@example.com\n');

  for (const name of HOME_VARIABLES) process.env[name] = isolatedHome;
  for (const name of CLEARED_VARIABLES) delete process.env[name];

  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  };
}
