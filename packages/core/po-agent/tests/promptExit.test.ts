import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), '../dist/index.mjs');
/** Far below the 60 s retention: the process must not wait for its eviction timers. */
const EXIT_WITHIN_MS = 5_000;

const SCRIPT = `
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
const { MemoryStorage, UsageDoc, createSession } = await import(${JSON.stringify(pathToFileURL(DIST).href)});
const session = createSession(new MemoryStorage(), { documentRetentionMs: 60_000 });
const conversation = await session.commit((tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }), BACKGROUND_CONTEXT);
await session.commit(async (tx) => { await tx.doc(UsageDoc, conversation.id); }, BACKGROUND_CONTEXT);
console.log('committed');
`;

describe('Node host timers', () => {
  it('lets an idle process exit right after its last commit without closing the session', () => {
    const started = Date.now();
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', SCRIPT], {
      cwd: path.dirname(DIST),
      encoding: 'utf8',
      timeout: EXIT_WITHIN_MS,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe('committed');
    expect(result.status).toBe(0);
    expect(Date.now() - started).toBeLessThan(EXIT_WITHIN_MS);
  });
});
