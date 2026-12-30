import { SessionManager } from '@earendil-works/pi-coding-agent';
import { expect, it } from 'vitest';

it('still finds the private SessionManager members bridgedSessionManager.ts uses', () => {
  const manager = SessionManager.inMemory('/tmp') as unknown as Record<string, unknown>;
  expect(Array.isArray(manager.fileEntries)).toBe(true);
  for (const member of ['_buildIndex', '_persist', '_appendEntry']) expect(typeof manager[member]).toBe('function');
});
