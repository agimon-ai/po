import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  createPoServerHost,
  PO_FILE_WATCH_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  type PoFileWatchService,
  PoServerScope,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { createDurableObjectPlatform } from '../src/composition/platform';
import { fileFixture } from './support/fileFixture';

it('releases Durable Object watches by lease, owner and plugin generation', async () => {
  const { storage, database } = fileFixture();
  const platform = createDurableObjectPlatform({
    storage: storage as Parameters<typeof createDurableObjectPlatform>[0]['storage'],
    objectId: 'test',
  });
  const scope = await PoServerScope.open('session');
  const host = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', sessionId: 'test', onNotice: () => undefined },
  });
  const services = new Map<string, PoFileWatchService>();
  function plugin(name: string) {
    const root = defineRoot(
      Effect.gen(function* () {
        const service = (yield* PO_SERVER_SCOPE_CONTRACT).resolve(PO_FILE_WATCH_CONTRACT);
        if (!service) throw new Error('Missing watch service');
        services.set(name, service);
        return service;
      }),
    );
    return defineEffectServerPlugin({ name, session: { roots: [root], contributions: {} } });
  }
  try {
    await scope.serve({ host, platform });
    await scope.install([plugin('first'), plugin('second')]);
    const path = '/workspace/SKILL.md';
    const env = platform.env('/workspace');
    const write = async (content: string) =>
      expect((await env.writeFile(path, content, BACKGROUND_CONTEXT)).ok).toBe(true);
    async function subscribe(name: string) {
      const changed = vi.fn();
      const result = await services.get(name)!.watch([{ path }], changed, BACKGROUND_CONTEXT);
      if (!result.ok) throw result.error;
      return { changed, lease: result.value };
    }
    const a = await subscribe('first');
    const b = await subscribe('first');
    const other = await subscribe('second');
    await write('one');
    expect(a.changed).toHaveBeenCalledOnce();
    await a.lease.release();
    await write('two');
    expect(a.changed).toHaveBeenCalledOnce();
    expect(b.changed).toHaveBeenCalledTimes(2);
    await services.get('first')!.releaseAll();
    const reopened = await subscribe('first');
    await write('three');
    expect(b.changed).toHaveBeenCalledTimes(2);
    expect(reopened.changed).toHaveBeenCalledOnce();
    await scope.uninstall(['first']);
    await write('four');
    expect(reopened.changed).toHaveBeenCalledOnce();
    expect(other.changed).toHaveBeenCalledTimes(4);
  } finally {
    await scope.dispose();
    host.dispose();
    database.close();
  }
});
