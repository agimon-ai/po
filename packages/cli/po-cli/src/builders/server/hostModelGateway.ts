import type { ModelGatewayDefaultModel, ModelGatewayHostRuntime } from '@agimon-ai/po-core/modelGateway';
import type { ReadModelSettings } from '@agimon-ai/po-core/platform';
import { defaultModelCandidates } from '@agimon-ai/po-provider';

import { cliHost } from '../../bin/hostBootstrap';

/** What the host lends a contained workspace's model gateway: its own models and credentials, and its default. */
export interface HostModelGateway {
  readonly modelRuntime: ModelGatewayHostRuntime;
  /** The host's default tier's first signed-in model, else `models.default`, read again for each catalogue. */
  defaultModel(): Promise<ModelGatewayDefaultModel | undefined>;
}

/**
 * The host's model runtime for container gateways, read from the same `auth.json` and `models.json` a host session
 * reads. ponytail: providers that Pi extensions register (a local bridge) are not in it; containers see only the
 * providers the files and the ChatGPT sign-in configure.
 */
export async function createHostModelGateway(
  agentDirectory: string,
  modelSettings: ReadModelSettings,
  requestedScopes?: () => readonly string[],
): Promise<HostModelGateway> {
  const { nodeCodexOAuthCallbackServer } = cliHost.drivers.codex;
  const authPath = cliHost.path.join(agentDirectory, 'auth.json');
  const modelRuntime = await cliHost.drivers.createModelRuntime({
    authPath,
    modelsPath: cliHost.path.join(agentDirectory, 'models.json'),
    refreshOnCreate: false,
  });
  cliHost.drivers.registerCodexOAuth(modelRuntime, {
    ...(requestedScopes ? { requestedScopes } : {}),
    listenForCode: nodeCodexOAuthCallbackServer,
    timingSafeEqual: (left, right) => cliHost.hostCrypto.timingSafeEqual(left, right),
  });
  return {
    modelRuntime,
    defaultModel: async () => {
      const settings = await modelSettings();
      const candidates = defaultModelCandidates(settings);
      let chosen = candidates.find((candidate) => candidate.source === 'default');
      for (const candidate of candidates) {
        if (modelRuntime.getModel(candidate.provider, candidate.id) === undefined) continue;
        const available = (await modelRuntime.getAvailable(candidate.provider)).some(
          (entry) => entry.provider === candidate.provider && entry.id === candidate.id,
        );
        if (!available) continue;
        chosen = candidate;
        break;
      }
      if (chosen === undefined) return undefined;
      const thinkingLevel = settings.thinking ?? chosen.thinking;
      return {
        provider: chosen.provider,
        id: chosen.id,
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      };
    },
  };
}
