import { Effect } from 'effect';

import { activateVerifiedBundle, activateVerifiedPluginComposition } from '../../pwa/workerClient';
import type { SessionWebComposition } from '../../types/hub';

let pin: { key: string; ready: Promise<void> } | undefined;

/** Development preserves Vite navigation while using the normal verified asset URLs. */
export async function verifiedDevComposition(composition: SessionWebComposition, publicKey: string) {
  if (pin?.key !== publicKey) {
    const ready = (async () => {
      await navigator.serviceWorker.register('/sw.js?development=1', { scope: '/' });
      const result = await activateVerifiedBundle({ publicKey, minimumRevision: 1 });
      if (!result.ok) throw new Error(`Development signing key refused: ${result.code}.`);
      if (!navigator.serviceWorker.controller) {
        const controlled = await Effect.runPromise(
          Effect.callback<boolean>((resume) => {
            const cleanup = () => {
              clearTimeout(timeout);
              navigator.serviceWorker.removeEventListener('controllerchange', changed);
            };
            const changed = () => {
              if (!navigator.serviceWorker.controller) return;
              cleanup();
              resume(Effect.succeed(true));
            };
            const timeout = setTimeout(() => {
              navigator.serviceWorker.removeEventListener('controllerchange', changed);
              resume(Effect.succeed(false));
            }, 10_000);
            navigator.serviceWorker.addEventListener('controllerchange', changed);
            changed();
            return Effect.sync(cleanup);
          }),
        );
        if (!controlled) throw new Error('The verification worker did not take control.');
      }
    })();
    pin = { key: publicKey, ready };
    void ready.catch(() => {
      if (pin?.ready === ready) pin = undefined;
    });
  }
  await pin.ready;
  const verified = await activateVerifiedPluginComposition(composition);
  if (!verified.ok) throw new Error(`Plugin composition refused: ${verified.code}.`);
  return { url: (assetPath: string) => `${composition.verifiedAssetBaseUrl}${assetPath}`, close: () => {} };
}
