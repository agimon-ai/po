import { PO_LANG_CONTRACT } from '@agimon-ai/po-core/locale';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';

it('binds one po/lang at the host and withdraws it on stop', async () => {
  const scope = await PoServerScope.open('host');
  const registration = () => ({ mounted: true, dispose: vi.fn() });
  const host = {
    scope: 'host',
    context: { scope: 'host', cwd: '/repo', onNotice: vi.fn() },
    registerApi: registration,
    registerChannel: registration,
    registerMethod: registration,
    mounted: () => [],
    mountedChannels: () => [],
  } as unknown as PoServerHostService;
  await scope.serve({ host, platform: createNodePlatform() });
  try {
    expect(await scope.install([serverPlugin])).toEqual([serverPlugin.name]);
    const lang = scope.resolve(PO_LANG_CONTRACT);
    expect(lang).toBeDefined();
    lang!.register('zh-CN', { 'x.hi': '嗨' });
    expect(lang!.t('zh-CN', 'x.hi', 'Hi')).toBe('嗨');
    await scope.uninstall([serverPlugin.name]);
    expect(scope.resolve(PO_LANG_CONTRACT)).toBeUndefined();
    expect(await scope.install([serverPlugin])).toEqual([serverPlugin.name]);
    const replacement = scope.resolve(PO_LANG_CONTRACT);
    expect(replacement).not.toBe(lang);
    expect(replacement?.t('zh-CN', 'x.hi', 'Hi')).toBe('Hi');
  } finally {
    await scope.dispose();
  }
});
