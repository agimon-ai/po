import type { ChildProcess } from 'node:child_process';

import type { BrokerLockOwnership } from '@agimon-ai/po-host-node';
import type { CloudAccount } from '@agimon-ai/po-identity/desktopAccount';
import { Schema } from 'effect';

/** Only the inherited server child can request these calls. No cookie is serialized over IPC. */
export function attachOrgPluginLibraryBridge(
  child: ChildProcess,
  account: () => CloudAccount | undefined,
  brokerLock?: BrokerLockOwnership,
): void {
  let pending = 0;
  child.on('message', (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const message = value as Record<string, unknown>;
    if (
      message.type !== 'po:org-library:request' ||
      message.version !== 1 ||
      typeof message.requestId !== 'string' ||
      message.requestId.length > 128
    )
      return;
    const respond = (result: Record<string, unknown>) => {
      if (child.connected)
        child.send({ type: 'po:org-library:response', version: 1, requestId: message.requestId, ...result });
    };
    if (pending >= 8) {
      respond({ ok: false, error: 'Plugin library is busy.' });
      return;
    }
    pending++;
    void (async () => {
      try {
        const owner = account();
        if (!owner) throw new Error('Desktop account is not ready.');
        if (message.action === 'status') {
          const status = await owner.status();
          respond({
            ok: true,
            value: {
              ...status,
              ...(brokerLock ? { brokerLock } : {}),
            },
          });
        } else if (message.action === 'list') respond({ ok: true, value: await owner.listOrgPlugins() });
        else if (message.action === 'download') {
          const input = message.pin as Record<string, unknown> | undefined;
          const snapshot = await owner.listOrgPlugins();
          const release = snapshot.releases.find(
            (release) =>
              !release.removed &&
              input?.issuer === snapshot.origin &&
              ['org', 'personalOwner', 'name', 'version', 'sha256', 'integrity'].every(
                (key) => input?.[key] === release[key as keyof typeof release],
              ),
          );
          if (!release) throw new Error('This exact release is not in the signed-in library.');
          const bytes = await owner.downloadOrgPlugin(snapshot.origin, release);
          respond({ ok: true, value: Schema.encodeSync(Schema.Uint8ArrayFromBase64)(bytes) });
        } else throw new Error('Invalid plugin library action.');
      } catch (error) {
        respond({
          ok: false,
          error: error instanceof Error ? error.message : 'Plugin library request failed.',
          status: (error as { status?: unknown }).status,
          offline: error instanceof TypeError || (error instanceof Error && error.name === 'TimeoutError'),
        });
      } finally {
        pending--;
      }
    })();
  });
}
