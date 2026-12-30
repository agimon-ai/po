import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import type { PoLatentCatalog, PoLatentOfferReader } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import {
  publishWorkflowLatentOffers,
  WORKFLOW_LATENT_SOURCE,
  workflowLatentOffers,
} from '../../../src/services/latentOffers';

function fakeScope(present: boolean) {
  const readers = new Map<string, PoLatentOfferReader>();
  const catalog: PoLatentCatalog = {
    register(source, read) {
      readers.set(source, read);
      return () => readers.delete(source);
    },
    list: async () => [],
  };
  const scope = {
    follow: (_contract: unknown, attach: (value: PoLatentCatalog) => (() => void) | void) => {
      if (!present) return () => {};
      const cleanup = attach(catalog);
      return () => cleanup?.();
    },
  } as unknown as Pick<PoServerScopeService, 'follow'>;
  return { scope, readers };
}

const sel = (modes: string[] = []): PoHeadlessSelection =>
  ({ domains: ['web'], state: { mode: modes } }) as unknown as PoHeadlessSelection;

const workflow = { path: '/abs/release.workflow.yaml', name: 'release', description: 'Ship it', tags: [] };

describe('workflow latent offers', () => {
  it('lists workflow definitions without paths or the workflowAdmin namespace', () => {
    const offers = workflowLatentOffers([workflow], sel(['help']));
    expect(offers[0]).toMatchObject({ id: 'workflow:release', kind: 'settled-artifact', description: 'Ship it' });
    expect(JSON.stringify(offers)).not.toContain('/abs');
    expect(offers).toHaveLength(1);
  });

  it('registers, disposes, and does nothing without the catalog', async () => {
    const present = fakeScope(true);
    const stop = publishWorkflowLatentOffers(
      present.scope,
      async () => [workflow],
      () => sel(),
    );
    expect(await present.readers.get(WORKFLOW_LATENT_SOURCE)?.()).toHaveLength(1);
    stop();
    expect(present.readers.size).toBe(0);
    const absent = fakeScope(false);
    publishWorkflowLatentOffers(
      absent.scope,
      async () => [],
      () => sel(),
    )();
    expect(absent.readers.size).toBe(0);
  });
});
