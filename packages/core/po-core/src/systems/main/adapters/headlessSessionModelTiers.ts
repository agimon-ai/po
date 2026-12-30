import { PO_MODEL_HEALTH_CONTRACT, PO_MODEL_TIERS_CONTRACT } from '../../../schemas/modelTiers';
import { PO_MODEL_SETTINGS_CONTRACT } from '../../../schemas/sharedModels';
import type { PoServerScope } from '../../../server/serverScope';
import { createModelTierService } from '../../../services/modelTierResolver';
import { observe } from '../../../services/serverTelemetry';
import type { HeadlessSessionState } from './headlessSessionState';

/** Background model picking: plugin models, then host tiers upward, then this session's model. */
export async function bindSessionModelTiers(scope: PoServerScope, shared: HeadlessSessionState): Promise<void> {
  const { options, resolved } = shared;
  const hostHealth = scope.resolve(PO_MODEL_HEALTH_CONTRACT);
  await scope.bind(
    PO_MODEL_TIERS_CONTRACT,
    createModelTierService({
      ...(hostHealth ? { health: hostHealth } : {}),
      readTiers: async () => (await scope.resolve(PO_MODEL_SETTINGS_CONTRACT)?.read())?.tiers,
      availableModels: async () => {
        if (shared.disposed) return undefined;
        const { modelRuntime } = shared;
        return (await modelRuntime.getAvailable())
          .filter((model) => modelRuntime.hasConfiguredAuth(model.provider))
          .map(({ provider, id }) => ({ provider, id }));
      },
      sessionModel: () => {
        const current = shared.currentModel;
        if (!current) return undefined;
        const thinking = resolved.thinkingLevel;
        return {
          model: `${current.provider}/${current.id}`,
          ...(thinking === undefined || thinking === 'off' ? {} : { thinking }),
        };
      },
      record: (event, attributes) =>
        observe(
          Promise.resolve().then(() =>
            options.telemetry?.recordEvent?.(`po_server.${event}`, { session_id: options.sessionId, ...attributes }),
          ),
        ),
    }),
  );
}
