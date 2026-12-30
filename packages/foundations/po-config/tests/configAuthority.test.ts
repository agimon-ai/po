import { describe, expect, it } from 'vitest';

import { assertLayerMayDeclare, authorizeConfigEdit } from '../src/services/configAuthority';

const key = (dotted: string) => dotted.split('.');

describe('authorizeConfigEdit', () => {
  it('lets a mount write its own layer and refuses another scope without approval', () => {
    expect(authorizeConfigEdit('host', { layer: 'host', keyPaths: [key('models.tiers')] })).toEqual({ allowed: true });
    expect(authorizeConfigEdit('session', { layer: 'host', keyPaths: [key('wake.planner.model')] })).toMatchObject({
      allowed: false,
      reason: 'mount-scope',
    });
    expect(
      authorizeConfigEdit('session', {
        layer: 'host',
        keyPaths: [key('wake.planner.model')],
        approval: { layer: 'host', reference: 'approval-1' },
      }),
    ).toEqual({ allowed: true });
    expect(
      authorizeConfigEdit('workspace', {
        layer: 'session',
        keyPaths: [key('models.defaultTier')],
        approval: { layer: 'session', reference: 'x' },
      }),
    ).toMatchObject({ allowed: false, reason: 'mount-scope' });
    expect(authorizeConfigEdit('host', { layer: 'workspace', keyPaths: [key('canvas.directory')] })).toMatchObject({
      allowed: false,
      reason: 'mount-scope',
    });
  });

  it('enforces layer scope: host-only, workspace-only and non-portable keys', () => {
    expect(
      authorizeConfigEdit('workspace', { layer: 'workspace', keyPaths: [key('providers.packages')] }),
    ).toMatchObject({
      allowed: false,
      reason: 'layer-scope',
    });
    expect(authorizeConfigEdit('host', { layer: 'host', keyPaths: [key('projectTrust')] })).toMatchObject({
      allowed: false,
      reason: 'layer-scope',
    });
    expect(authorizeConfigEdit('host', { layer: 'global', keyPaths: [key('models.tiers.fast.models')] })).toMatchObject(
      {
        allowed: false,
        reason: 'layer-scope',
      },
    );
    expect(authorizeConfigEdit('host', { layer: 'global', keyPaths: [key('models.defaultTier')] })).toEqual({
      allowed: true,
    });
    expect(authorizeConfigEdit('workspace', { layer: 'workspace', keyPaths: [key('models.defaultTier')] })).toEqual({
      allowed: true,
    });
  });

  it('keeps sessions to the allowlist', () => {
    expect(authorizeConfigEdit('session', { layer: 'session', keyPaths: [key('models.defaultTier')] })).toEqual({
      allowed: true,
    });
    expect(
      authorizeConfigEdit('session', { layer: 'session', keyPaths: [['subagents', 'agents', 'po.scout', 'model']] }),
    ).toEqual({ allowed: true });
    for (const dotted of [
      'models.tiers',
      'review.features.code.models',
      'notifications.idleCheck',
      'wake.planner.model',
    ])
      expect(authorizeConfigEdit('session', { layer: 'session', keyPaths: [key(dotted)] }), dotted).toMatchObject({
        allowed: false,
        reason: 'session-allowlist',
      });
  });

  it('gates workspace review.features on trust and never lets global or session carry it', () => {
    const keyPaths = [key('review.features.code.models')];
    expect(authorizeConfigEdit('workspace', { layer: 'workspace', keyPaths })).toMatchObject({
      reason: 'review-trust',
    });
    expect(authorizeConfigEdit('workspace', { layer: 'workspace', keyPaths, reviewFeaturesTrusted: true })).toEqual({
      allowed: true,
    });
    expect(authorizeConfigEdit('host', { layer: 'host', keyPaths })).toEqual({ allowed: true });
    expect(authorizeConfigEdit('host', { layer: 'global', keyPaths })).toMatchObject({ reason: 'layer-scope' });
  });

  it('assertLayerMayDeclare throws for a key the layer may not hold', () => {
    expect(() => assertLayerMayDeclare('workspace', key('wake.planner.model'))).toThrow(/host/);
    expect(() => assertLayerMayDeclare('session', key('voice.language'))).not.toThrow();
  });
});
