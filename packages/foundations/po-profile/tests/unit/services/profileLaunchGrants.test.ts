import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { createProfileLaunchGrants } from '../../../src/services/profileLaunchGrants';

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('createProfileLaunchGrants', () => {
  it('issues and verifies short-lived grants backed by explicit and role-based launchGrants', async () => {
    const home = tempDir('po-plg-home-');
    const repo = tempDir('po-plg-repo-');
    const platform = createNodePlatform();
    const fsEnv = platform.env(repo);

    writeFile(path.join(home, '.po', 'agents', 'alice', 'profile.md'), '---\nname: Alice\nrole: writer\n---\n# Alice');
    writeFile(path.join(home, '.po', 'agents', 'secret-personal', 'profile.md'), '# Personal');
    writeFile(
      path.join(home, '.po', 'profiles.yaml'),
      [
        'profiles:',
        '  roots: [agents]',
        '  launchGrants:',
        "    '@agimon-ai/po-agiflow':",
        '      profiles: roles:writer',
      ].join('\n'),
    );

    writeFile(path.join(repo, 'agents', 'repo-worker', 'profile.md'), '# Repo Worker');
    writeFile(
      path.join(repo, '.po', 'profiles.yaml'),
      [
        'profiles:',
        '  roots: [agents]',
        '  launchGrants:',
        "    '@agimon-ai/po-repo-plugin':",
        '      profiles: [repo-worker, secret-personal]',
      ].join('\n'),
    );

    let clock = 1_000_000;
    const grants = createProfileLaunchGrants({
      path: platform.path,
      fs: fsEnv,
      homeDirectory: home,
      environment: {},
      now: () => clock,
      defaultTtlMs: 30_000,
    });

    const aliceGrant = await grants.issueForPackage({
      packageName: '@agimon-ai/po-agiflow',
      profile: 'alice',
      cwd: repo,
      parentSessionId: 'parent-1',
    });
    expect(aliceGrant.token).toMatch(/^plg_[0-9a-f]{48}$/);
    expect(aliceGrant.source).toBe('package-config');
    expect(grants.verify({ token: aliceGrant.token, profile: 'alice', parentSessionId: 'parent-1' })).toEqual({
      valid: true,
      grant: {
        profile: 'alice',
        source: 'package-config',
        packageName: '@agimon-ai/po-agiflow',
        parentSessionId: 'parent-1',
        expiresAt: 1_030_000,
      },
    });

    // Repository launchGrants authorize repository-origin profiles...
    const repoGrant = await grants.issueForPackage({
      packageName: '@agimon-ai/po-repo-plugin',
      profile: 'repo-worker',
      cwd: repo,
    });
    expect(grants.verify({ token: repoGrant.token, profile: 'repo-worker' }).valid).toBe(true);

    // ...but repository launchGrants MUST NOT escalate to personal profiles!
    await expect(
      grants.issueForPackage({
        packageName: '@agimon-ai/po-repo-plugin',
        profile: 'secret-personal',
        cwd: repo,
      }),
    ).rejects.toThrow(/not authorized/i);

    // Unauthorized package fails closed.
    await expect(
      grants.issueForPackage({
        packageName: '@agimon-ai/po-untrusted',
        profile: 'alice',
        cwd: repo,
      }),
    ).rejects.toThrow(/not authorized/i);

    // Mismatches and expiration fail closed.
    expect(grants.verify({ token: aliceGrant.token, profile: 'repo-worker', parentSessionId: 'parent-1' })).toEqual({
      valid: false,
      reason: 'profile_mismatch',
    });
    expect(grants.verify({ token: aliceGrant.token, profile: 'alice', parentSessionId: 'parent-2' })).toEqual({
      valid: false,
      reason: 'session_mismatch',
    });

    clock += 30_000;
    expect(grants.verify({ token: aliceGrant.token, profile: 'alice', parentSessionId: 'parent-1' })).toEqual({
      valid: false,
      reason: 'expired',
    });
  });

  it('issues, verifies, consumes, and revokes workflow admission grants', () => {
    let clock = 2_000_000;
    const grants = createProfileLaunchGrants({
      now: () => clock,
      defaultTtlMs: 15_000,
    });

    const issued = grants.issueForWorkflow({
      profile: 'reviewer',
      parentSessionId: 'wf-session-1',
      runId: 'run-99',
      job: 'review',
    });

    expect(issued.source).toBe('workflow-admission');
    expect(
      grants.verify({
        token: issued.token,
        profile: 'reviewer',
        parentSessionId: 'wf-session-1',
        packageName: '@agimon-ai/po-workflow',
      }).valid,
    ).toBe(true);

    expect(
      grants.verify({
        token: issued.token,
        profile: 'reviewer',
        parentSessionId: 'wf-session-1',
        packageName: '@agimon-ai/po-other',
      }),
    ).toEqual({ valid: false, reason: 'package_mismatch' });

    grants.revoke(issued.token);
    expect(grants.verify({ token: issued.token, profile: 'reviewer', parentSessionId: 'wf-session-1' })).toEqual({
      valid: false,
      reason: 'revoked',
    });

    const singleUse = grants.issueForWorkflow({
      profile: 'writer',
      parentSessionId: 'wf-session-1',
    });
    expect(
      grants.verify({
        token: singleUse.token,
        profile: 'writer',
        parentSessionId: 'wf-session-1',
        consume: true,
      }).valid,
    ).toBe(true);
    expect(
      grants.verify({
        token: singleUse.token,
        profile: 'writer',
        parentSessionId: 'wf-session-1',
      }),
    ).toEqual({ valid: false, reason: 'unknown' });
  });
});
