import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CODEX_PROVIDER_ID } from '@agimon-ai/po-provider';
import { afterEach, describe, expect, it } from 'vitest';

import { createCodexAuthReader } from '../../src/services/chatgptLogin';

const directories: string[] = [];
afterEach(async () => {
  // Pi provider registration refreshes in the background, so its async file locks can overlap cleanup.
  for (const directory of directories.splice(0))
    await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function readerFor(auth: unknown) {
  const agentDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-codex-auth-'));
  directories.push(agentDirectory);
  if (auth !== undefined) fs.writeFileSync(path.join(agentDirectory, 'auth.json'), JSON.stringify(auth));
  return createCodexAuthReader({
    path,
    environment: { PI_CODING_AGENT_DIR: agentDirectory },
    homeDirectory: agentDirectory,
    authStore: {
      async read(authPath) {
        try {
          return JSON.parse(await fs.promises.readFile(authPath, 'utf8'));
        } catch {
          return {};
        }
      },
      async write(authPath, entries) {
        await fs.promises.writeFile(authPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
      },
    },
  });
}

describe('createCodexAuthReader().signedIn', () => {
  it('is false without the shared sign-in, matching the credentials refusal', async () => {
    const reader = readerFor(undefined);
    expect(await reader.signedIn()).toBe(false);
    await expect(reader.credentials('sign in first')).rejects.toThrow('sign in first');
  });

  it('is true when the shared sign-in is on disk', async () => {
    const reader = readerFor({
      [CODEX_PROVIDER_ID]: { type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 3_600_000 },
    });
    expect(await reader.signedIn()).toBe(true);
  });

  it('does not count a different provider as the shared sign-in', async () => {
    const reader = readerFor({
      anthropic: { type: 'oauth', access: 'a', refresh: 'r', expires: Date.now() + 3_600_000 },
    });
    expect(await reader.signedIn()).toBe(false);
  });
});
