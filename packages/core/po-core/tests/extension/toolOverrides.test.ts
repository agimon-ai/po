import { describe, expect, it } from 'vitest';

import { PO_TOOL_OVERRIDES_CONTRACT } from '../../src/schemas/toolOverrides';
import { PoServerScope } from '../../src/server/serverScope';
import { createPoToolOverridesService } from '../../src/services/toolOverrides';

describe('Po tool override contract', () => {
  it('grants and releases one atomic first-owner claim', () => {
    const service = createPoToolOverridesService('runtime-1');
    const edit = service.claim({ source: '@example/edit', tools: ['read', 'grep', 'edit', 'read'] });

    expect(edit).toMatchObject({ granted: true, tools: ['read', 'grep', 'edit'] });
    expect(service.owner('read')).toBe('@example/edit');
    expect(service.owner('write')).toBeUndefined();

    const conflict = service.claim({ source: '@example/other', tools: ['write', 'read'] });
    expect(conflict.granted).toBe(false);
    conflict.dispose();
    expect(service.owner('write')).toBeUndefined();

    edit.dispose();
    edit.dispose();
    expect(service.owner('read')).toBeUndefined();
    expect(service.claim({ source: '@example/other', tools: ['write', 'read'] }).granted).toBe(true);
  });

  it('publishes through the session scope and rejects invalid claims', async () => {
    expect(() => createPoToolOverridesService('')).toThrow('require a runtime generation');
    const root = await PoServerScope.open('session');
    const service = createPoToolOverridesService('runtime-1');
    const release = await root.bind(PO_TOOL_OVERRIDES_CONTRACT, service);

    expect(root.resolve(PO_TOOL_OVERRIDES_CONTRACT)).toBe(service);
    expect(() => service.claim({ source: '', tools: ['read'] })).toThrow('source must not be empty');
    expect(() => service.claim({ source: '@example/edit', tools: [] })).toThrow('tools must not be empty');
    expect(() => service.claim({ source: '@example/edit', tools: [''] })).toThrow('tool must not be empty');

    await release();
    expect(root.resolve(PO_TOOL_OVERRIDES_CONTRACT)).toBeUndefined();
    await root.dispose();
  });
});
