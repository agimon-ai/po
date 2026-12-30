import { expect } from 'vitest';
import type { TestHarness } from 'wrangler';

// Live session RPC references prevent idle eviction. Force a restart in the test build only.
export async function restartOwner(server: TestHarness) {
  const { PO_OWNER } = (await server.getWorker().getEnv()) as { PO_OWNER: DurableObjectNamespace };
  const owner = () =>
    PO_OWNER.get(PO_OWNER.idFromName('owner')) as unknown as {
      testInstance(): Promise<string>;
      testRestart(): Promise<void>;
    };
  const before = await owner().testInstance();
  await expect(owner().testRestart()).rejects.toThrow();
  expect(await owner().testInstance()).not.toBe(before);
}

export const ownerRestartPlugin = {
  name: 'test-owner-restart',
  transform(code: string, id: string) {
    if (!id.endsWith('/src/composition/poOwnerObject.ts')) return;
    return code.replace(
      '  override async alarm()',
      `  private readonly restartInstance = crypto.randomUUID();
  async testInstance() { return this.restartInstance; }
  async testRestart() { this.ctx.abort('test restart'); }
  override async alarm()`,
    );
  },
};
