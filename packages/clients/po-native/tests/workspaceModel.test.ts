import { describe, expect, it } from 'vitest';

import { workspacePageState } from '../src/screens/workspaceModel';

const ready = { hostStatus: 'connected' as const, workspace: {}, loading: false };

describe('workspace page availability', () => {
  it('does not render live plugin controls for a forgotten, offline or unavailable workspace', () => {
    expect(workspacePageState(ready)).toBe('ready');
    expect(workspacePageState({ ...ready, hostStatus: undefined })).toBe('missing');
    expect(workspacePageState({ ...ready, workspace: undefined })).toBe('missing');
    expect(workspacePageState({ ...ready, hostStatus: 'disconnected' })).toBe('offline');
    expect(workspacePageState({ ...ready, hostStatus: 'update_required' })).toBe('offline');
    expect(workspacePageState({ ...ready, workspace: { available: false } })).toBe('unavailable');
  });

  it('keeps loading and composition failures separate from an empty installed workspace', () => {
    expect(workspacePageState({ ...ready, loading: true })).toBe('loading');
    expect(workspacePageState({ ...ready, hostStatus: 'connecting' })).toBe('loading');
    expect(workspacePageState({ ...ready, error: 'Unable to verify bundle' })).toBe('error');
    expect(workspacePageState({ ...ready, loading: true, workspace: undefined })).toBe('loading');
  });
});
