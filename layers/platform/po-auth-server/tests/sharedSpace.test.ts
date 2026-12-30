import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it } from 'vitest';

import { createSharedSpaceProvider, sharedSpaceRoot } from '../src/services/sharedSpace';

const { path } = createNodePlatform();
const signal = new AbortController().signal;

describe('the shared space provider', () => {
  it('opens the org folder to current members of this issuer only, checked on every call', async () => {
    const members = new Set(['ann@org-a', 'bob@org-a', 'ann@org-b']);
    const shared = createSharedSpaceProvider({
      path,
      issuer: 'https://hub',
      spaceRoot: '/home/.po/agent/po-space',
      isMember: async (subject, org) => members.has(`${subject}@${org}`),
    });
    const ann = { principal: { issuer: 'https://hub', subject: 'ann' }, org: 'org-a' };
    const annRoot = (await shared.resolve(ann, signal))!.root;
    expect(path.dirname(annRoot)).toBe(path.join('/home/.po/agent/po-space', 'orgs'));
    expect(path.basename(annRoot)).toMatch(/^[0-9a-f]{64}$/u);
    expect(annRoot).not.toContain('org-a');
    // Every member of the org shares one folder; another org has its own.
    expect((await shared.resolve({ ...ann, principal: { ...ann.principal, subject: 'bob' } }, signal))!.root).toBe(
      annRoot,
    );
    expect((await shared.resolve({ ...ann, org: 'org-b' }, signal))!.root).not.toBe(annRoot);
    // A deleted team's purge removes exactly the folder its members were served.
    expect(await sharedSpaceRoot('/home/.po/agent/po-space', 'org-a', path)).toBe(annRoot);
    // Not a member, another issuer, no org, or a local caller: no Shared at all.
    expect(await shared.resolve({ ...ann, org: 'org-c' }, signal)).toBeUndefined();
    expect(await shared.resolve({ ...ann, principal: { issuer: 'https://elsewhere', subject: 'ann' } }, signal)).toBe(
      undefined,
    );
    expect(await shared.resolve({ principal: ann.principal }, signal)).toBeUndefined();
    expect(await shared.resolve({}, signal)).toBeUndefined();
    // A removed member loses it on the next call.
    members.delete('ann@org-a');
    expect(await shared.resolve(ann, signal)).toBeUndefined();
  });

  it('surfaces a membership lookup failure instead of guessing', async () => {
    const shared = createSharedSpaceProvider({
      path,
      issuer: 'https://hub',
      spaceRoot: '/po-space',
      isMember: async () => {
        throw new Error('database unavailable');
      },
    });
    await expect(
      shared.resolve({ principal: { issuer: 'https://hub', subject: 'ann' }, org: 'org-a' }, signal),
    ).rejects.toThrow('database unavailable');
  });
});
