import { globalPoConfigPath } from '@agimon-ai/po-config';
import { defineServerMethod, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { Cause, Effect, type Path } from 'effect';

import { iosSettingsMethod } from '../../../schemas/iosSettingsMethods';
import { invokeIos, type IosInvocation } from '../../../services/iosInvocation';
import type { IosSettingsRoot, IosSettingsStatus } from '../../../types/iosSettings';

export function createIosSettingsMethod(
  host: PoServerHostService,
  root: IosSettingsRoot,
  invocation: IosInvocation,
  path: Path.Path,
) {
  return defineServerMethod(iosSettingsMethod, async (_, caller) => {
    // Resolve on each request, never retain a pool after the elected activation is withdrawn.
    const { pool, runtime } = root.resolveIosServices();
    const result: IosSettingsStatus = {
      active: pool !== undefined && runtime !== undefined,
      configFile:
        runtime?.configFile ??
        (host.context.homeDirectory
          ? globalPoConfigPath(host.context.homeDirectory, host.context.environment ?? {}, path)
          : ''),
      ...(runtime ? { applied: runtime.applied } : {}),
      phones: [],
      runtimes: [],
    };
    if (!pool)
      return {
        ...result,
        inventoryError: 'The iOS service is not active.',
        runtimeError: 'The iOS service is not active.',
      };
    const [phones, runtimes] = await invokeIos(
      invocation,
      Effect.all(
        [
          Effect.result(
            Effect.tryPromise({ try: () => pool.devices(), catch: (cause) => new Cause.UnknownError(cause) }),
          ),
          Effect.result(
            Effect.tryPromise({
              try: () => pool.simctl.listRuntimes(),
              catch: (cause) => new Cause.UnknownError(cause),
            }),
          ),
        ],
        { concurrency: 2 },
      ),
      caller.signal,
    );
    if (phones._tag === 'Success') {
      result.phones = phones.success.map(({ udid, name, paired, connected, leased, availability }) => ({
        udid,
        name,
        paired,
        connected,
        leased,
        availability,
      }));
    } else {
      result.inventoryError = 'Physical phone inventory is unavailable on this host.';
    }
    if (runtimes._tag === 'Success') {
      result.runtimes = runtimes.success
        .filter((runtime) => runtime.platform === 'iOS')
        .map((runtime) => ({
          identifier: runtime.identifier,
          name: runtime.name,
          isAvailable: runtime.isAvailable,
          models: runtime.supportedDeviceTypes.map(({ identifier, name }) => ({ identifier, name })),
        }));
    } else {
      result.runtimeError = 'Simulator models and runtimes could not be discovered on this host.';
    }
    return result;
  });
}
