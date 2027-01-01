import { describe, expect, it } from 'vitest';

import { createWebAuthn } from '../../../src/services/webauthn';
import {
  challengeIsFresh,
  STEP_UP_CHALLENGE_TTL_MS,
  isQuickTunnelHost,
  stepUpActionFor,
} from '../../../src/services/webauthnPolicy';

describe('stepUpActionFor', () => {
  it('requires the settings write gesture for both host profile editors, not for reads', () => {
    for (const section of ['profile', 'default']) {
      const route = `/api/plugins/profile/management/${section}`;
      expect(stepUpActionFor('PUT', route)).toBe('settings.write');
      expect(stepUpActionFor('GET', route)).toBeUndefined();
    }
  });

  it('gates curated code installation, not status reads', () => {
    expect(stepUpActionFor('POST', '/api/plugins/marketplace/installs')).toBe('settings.write');
    expect(stepUpActionFor('DELETE', '/api/plugins/marketplace/installs/id')).toBe('settings.write');
    expect(stepUpActionFor('GET', '/api/plugins/marketplace/installs/id')).toBeUndefined();
    expect(stepUpActionFor('GET', '/api/plugins/marketplace/catalog')).toBeUndefined();
  });
  it('gates browser profile deletion on both mounts, not the list', () => {
    expect(stepUpActionFor('DELETE', '/api/plugins/browse/profiles/work')).toBe('settings.write');
    expect(stepUpActionFor('DELETE', '/api/workspaces/w1/plugins/browse/profiles/work')).toBe('settings.write');
    expect(stepUpActionFor('GET', '/api/plugins/browse/profiles')).toBeUndefined();
  });
  it('gates default and pinned model writes, not reads', () => {
    for (const route of [
      '/api/plugins/po/default-model',
      '/api/plugins/po/pinned-models',
      '/api/plugins/po/default-thinking',
      '/api/plugins/wake/evaluator',
    ]) {
      expect(stepUpActionFor('PUT', route)).toBe('settings.write');
      expect(stepUpActionFor('GET', route)).toBeUndefined();
    }
  });
  it('gates reviving a session exactly as it gates creating one', () => {
    // Reviving starts an agent in a directory. A paired remote device reaching
    // it without step-up would be creating a session by another name.
    expect(stepUpActionFor('POST', '/api/workspaces/w/sessions')).toBe('session.create');
    expect(stepUpActionFor('POST', '/api/workspaces/w/resume')).toBe('session.create');
    expect(stepUpActionFor('POST', '/api/workspaces/w/sessions/one/submit')).toBe('session.create');
    expect(stepUpActionFor('GET', '/api/workspaces/w/sessions/one/submit')).toBeUndefined();
    expect(stepUpActionFor('POST', '/api/workspaces/w/sessions/one/revive')).toBe('session.create');
    expect(stepUpActionFor('POST', '/api/workspaces/w/sessions/one/recovery')).toBe('session.create');
    expect(stepUpActionFor('GET', '/api/workspaces/w/sessions/one/recovery')).toBeUndefined();
    expect(stepUpActionFor('POST', '/api/workspaces/w/sessions/one/resume')).toBe('session.create');
  });

  it("gates choosing a workspace's sandbox, but not reading the workspace", () => {
    expect(stepUpActionFor('PATCH', '/api/workspaces/w')).toBe('settings.write');
    expect(stepUpActionFor('GET', '/api/workspaces/w')).toBeUndefined();
    expect(stepUpActionFor('PATCH', '/api/workspaces/w/extra')).toBeUndefined();
  });

  it('gates remote role changes as settings writes', () => {
    expect(stepUpActionFor('POST', '/api/workspaces/w/sessions/one/role')).toBe('settings.write');
  });
  it('gates a git worktree session from the new-session dialog, but not its branch listing', () => {
    expect(stepUpActionFor('POST', '/api/workspaces/w/plugins/git/sessions')).toBe('session.create');
    expect(stepUpActionFor('GET', '/api/workspaces/w/plugins/git/branches')).toBeUndefined();
    expect(stepUpActionFor('POST', '/api/workspaces/w/plugins/git/sessions/extra')).toBeUndefined();
  });

  it("gates writing a workspace's git remote credentials, but not reading them", () => {
    expect(stepUpActionFor('PUT', '/api/workspaces/w/plugins/git/auth')).toBe('settings.write');
    expect(stepUpActionFor('GET', '/api/workspaces/w/plugins/git/auth')).toBeUndefined();
    expect(stepUpActionFor('PUT', '/api/workspaces/w/plugins/git/auth/extra')).toBeUndefined();
  });

  it('gates changing the default preset, but not reading presets', () => {
    expect(stepUpActionFor('PUT', '/api/settings/presets')).toBe('settings.write');
    expect(stepUpActionFor('GET', '/api/settings/presets')).toBeUndefined();
    expect(stepUpActionFor('PUT', '/api/settings/presets/extra')).toBeUndefined();
  });

  it.each(['create', 'rename', 'delete', 'add-layer', 'remove-layer'])(
    'requires settings step-up for preset %s on either mount',
    (operation) => {
      for (const base of ['/api/settings', '/api/workspaces/w/settings']) {
        expect(stepUpActionFor('PUT', `${base}/presets/${operation}`)).toBe('settings.write');
        expect(stepUpActionFor('GET', `${base}/presets/${operation}`)).toBeUndefined();
        expect(stepUpActionFor('PUT', `${base}/presets/${operation}/extra`)).toBeUndefined();
      }
    },
  );

  it.each(['', '/create', '/rename', '/delete', '/add-layer', '/remove-layer'])(
    'refuses preset %s without a fresh settings assertion',
    async (suffix) => {
      let now = 0;
      const passkeys = createWebAuthn({
        publicOrigin: () => 'https://po.example.com',
        credentials: () => [],
        saveCredential: () => {},
        removeCredential: () => false,
        now: () => now,
      });
      for (const base of ['/api/settings', '/api/workspaces/w/settings']) {
        const action = stepUpActionFor('PUT', `${base}/presets${suffix}`)!;
        expect(action).toBe('settings.write');
        expect(await passkeys.finishStepUp('missing', 'caller', action, {})).toBe(false);
        const ceremony = await passkeys.beginStepUp('caller', action);
        expect(ceremony).toBeDefined();
        now += STEP_UP_CHALLENGE_TTL_MS;
        expect(await passkeys.finishStepUp(ceremony!.ceremonyId, 'caller', action, {})).toBe(false);
      }
    },
  );

  it('gates creating and revoking a session MCP client, but not listing them', () => {
    expect(stepUpActionFor('DELETE', '/api/workspaces/w/sessions/one/mcp/clients/c')).toBe('mcp.authorize');
    expect(stepUpActionFor('POST', '/api/workspaces/w/sessions/one/mcp/clients')).toBe('mcp.authorize');
    expect(stepUpActionFor('GET', '/api/workspaces/w/sessions/one/mcp/clients')).toBeUndefined();
  });
  it.each(['POST', 'PATCH', 'DELETE'])('gates saved MCP server %s at global and workspace scope', (method) => {
    for (const path of ['/api/plugins/mcp/servers', '/api/workspaces/w/plugins/mcp/servers']) {
      expect(stepUpActionFor(method, path)).toBe('settings.write');
      expect(stepUpActionFor(method.toLowerCase(), path)).toBe('settings.write');
    }
  });

  it.each(['GET', 'HEAD', 'OPTIONS', 'PUT'])('leaves unsupported saved MCP server %s ungated', (method) => {
    expect(stepUpActionFor(method, '/api/plugins/mcp/servers')).toBeUndefined();
    expect(stepUpActionFor(method, '/api/workspaces/w/plugins/mcp/servers')).toBeUndefined();
  });

  it.each(['POST', 'PATCH', 'DELETE'])('does not gate nonmatching saved MCP server paths for %s', (method) => {
    for (const path of [
      '/api/plugins/mcp/servers/',
      '/api/plugins/mcp/servers/one',
      '/api/workspaces/w/plugins/mcp/servers/',
      '/api/workspaces/w/plugins/mcp/servers/one',
      '/api/workspaces//plugins/mcp/servers',
      '/api/workspaces/w/extra/plugins/mcp/servers',
      '/api/workspaces/w/sessions/s/plugins/mcp/servers',
      '/api/plugins/other/servers',
      '/plugins/mcp/servers',
    ]) {
      expect(stepUpActionFor(method, path)).toBeUndefined();
    }
  });

  it.each(['PUT', 'DELETE'])(
    'gates plan mode %s on the host and workspace mounts, not reads or the session mount',
    (method) => {
      for (const path of ['/api/plugins/plan-modes/modes', '/api/workspaces/w/plugins/plan-modes/modes'])
        expect(stepUpActionFor(method, path)).toBe('settings.write');
      expect(stepUpActionFor('GET', '/api/plugins/plan-modes/modes')).toBeUndefined();
      expect(stepUpActionFor(method, '/api/plugins/plan-modes/modes/extra')).toBeUndefined();
      // The handler refuses the session mount itself; it is not a write path to gate.
      expect(stepUpActionFor(method, '/api/workspaces/w/sessions/s/plugins/plan-modes/modes')).toBeUndefined();
      // Editing a saved plan's text is ordinary plan work, not configuration.
      expect(stepUpActionFor('PUT', '/api/workspaces/w/sessions/s/plugins/plans/content')).toBeUndefined();
    },
  );

  it('preserves the existing MCP discovery and authorization guards', () => {
    expect(stepUpActionFor('POST', '/api/workspaces/w/plugins/mcp/repository/discover')).toBe('mcp.discover');
    expect(stepUpActionFor('POST', '/api/workspaces/w/plugins/mcp/repository/authorize')).toBe('mcp.authorize');
    expect(stepUpActionFor('DELETE', '/api/workspaces/w/plugins/mcp/repository/authorize/flow')).toBe('mcp.authorize');
  });

  it('leaves reading and stopping a session ungated', () => {
    expect(stepUpActionFor('GET', '/api/workspaces/w/sessions')).toBeUndefined();
    expect(stepUpActionFor('DELETE', '/api/workspaces/w/sessions/one')).toBeUndefined();
    expect(stepUpActionFor('POST', '/api/workspaces/w/sessions/one/restart')).toBeUndefined();
  });
});

describe('host link policy', () => {
  it('gates every link mutation but not authenticated hints or peer controls', () => {
    for (const action of ['prepare', 'accept', 'unlink'])
      expect(stepUpActionFor('POST', `/api/plugins/session-peer/link/${action}`)).toBe('peer.link');
    expect(stepUpActionFor('POST', '/api/plugins/session-peer/link/hint')).toBeUndefined();
    expect(stepUpActionFor('POST', '/api/plugins/session-peer/control')).toBeUndefined();
    expect(stepUpActionFor('GET', '/api/plugins/session-peer/link/prepare')).toBeUndefined();
  });
  it('recognizes rotating hostnames without trusting lookalike suffixes', () => {
    expect(isQuickTunnelHost('https://random.trycloudflare.com')).toBe(true);
    expect(isQuickTunnelHost('https://RANDOM.TRYCLOUDFLARE.COM/')).toBe(true);
    for (const value of [undefined, 'invalid', 'https://trycloudflare.com.evil.test', 'https://named.example.com'])
      expect(isQuickTunnelHost(value)).toBe(false);
  });
});

it.each(['POST', 'DELETE'])('requires passkey settings step-up for %s script management on both mounts', (method) => {
  for (const route of [
    '/api/plugins/profile/management/scripts',
    '/api/workspaces/w/plugins/profile/management/scripts',
  ]) {
    expect(stepUpActionFor(method, route)).toBe('settings.write');
    expect(stepUpActionFor(method.toLowerCase(), route)).toBe('settings.write');
    expect(stepUpActionFor('GET', route)).toBeUndefined();
    expect(stepUpActionFor('PUT', route)).toBeUndefined();
    expect(stepUpActionFor(method, `${route}/extra`)).toBeUndefined();
  }
  expect(stepUpActionFor(method, '/api/workspaces/w/sessions/s/plugins/profile/management/scripts')).toBeUndefined();
});

it.each(['/api/plugins/review-settings', '/api/workspaces/w/plugins/review-settings/'])(
  'requires settings step-up for writes to %s',
  (route) => {
    expect(stepUpActionFor('PUT', route)).toBe('settings.write');
    expect(stepUpActionFor('GET', route)).toBeUndefined();
  },
);

it('rejects future and expired gestures without adding step-up to ordinary chat', () => {
  expect(challengeIsFresh(100, 99, STEP_UP_CHALLENGE_TTL_MS)).toBe(false);
  expect(challengeIsFresh(100, 100 + STEP_UP_CHALLENGE_TTL_MS, STEP_UP_CHALLENGE_TTL_MS)).toBe(false);
  expect(stepUpActionFor('POST', '/api/workspaces/w/sessions/s/messages')).toBeUndefined();
});

it('asks for a device check before a card that needs one is approved and rejects expired gestures', async () => {
  let now = 0;
  const passkeys = createWebAuthn({
    publicOrigin: () => 'https://po.example.com',
    credentials: () => [],
    saveCredential: () => {},
    removeCredential: () => false,
    now: () => now,
  });
  const route = '/api/plugins/approval/approve';
  const action = stepUpActionFor('POST', route)!;
  expect(action).toBe('settings.write');
  expect(stepUpActionFor('GET', route)).toBeUndefined();
  expect(stepUpActionFor('POST', route + '/extra')).toBeUndefined();
  expect(await passkeys.finishStepUp('missing', 'caller', action, {})).toBe(false);
  const ceremony = await passkeys.beginStepUp('caller', action);
  expect(ceremony).toBeDefined();
  now += STEP_UP_CHALLENGE_TTL_MS;
  expect(await passkeys.finishStepUp(ceremony!.ceremonyId, 'caller', action, {})).toBe(false);
});

it('requires passkey settings step-up to save a shared playbook', () => {
  const route = '/api/workspaces/w/plugins/profile/management/playbook';
  expect(stepUpActionFor('PUT', route)).toBe('settings.write');
  expect(stepUpActionFor('GET', route)).toBeUndefined();
});
