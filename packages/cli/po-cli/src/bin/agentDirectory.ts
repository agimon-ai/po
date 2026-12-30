/** Pins Pi's agent directory before configuration or runtime imports read it. */
import { HARNESS_STATE_KEYS } from '@agimon-ai/po-config/harnessState';
import { HARNESS_STATE_POINTER } from '@agimon-ai/po-config/harnessStore';
import { initializeGlobalPoConfigAsync } from '@agimon-ai/po-config/init';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { initializeRuntimeEnvironment } from '@agimon-ai/po-host-node/runtimeEnvironment';

import { importPiAgent } from '../composition/piAgentImport';

export function prepareAgentDirectory(environment: NodeJS.ProcessEnv) {
  const runtimeEnvironment = initializeRuntimeEnvironment(import.meta.url, { env: environment });
  const platform = createNodePlatform();
  const { path } = platform;
  const poHome = poHomeDirectory(platform.homeDirectory, environment, path);
  environment.PI_CODING_AGENT_DIR = path.join(poHome, 'agent');

  if (runtimeEnvironment && environment.PO_ENVIRONMENT_RESET_HARNESS === '1') {
    // Direct web children may inherit stable state across an explicit environment boundary.
    delete environment.PO_ENVIRONMENT_RESET_HARNESS;
    for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)]) delete environment[key];
  }
  /** Finishes disk initialization before any entry point loads configuration or runtime modules. */
  async function initializeAgentDirectory(): Promise<void> {
    // Only the checkout-owned CLI seeds named configuration; installed launchers carry older templates.
    if (
      runtimeEnvironment?.checkoutRoot &&
      import.meta.filename.startsWith((await platform.localFiles.realpath(runtimeEnvironment.checkoutRoot)) + path.sep)
    ) {
      const homeDirectory = environment.HOME ?? platform.homeDirectory;
      await initializeGlobalPoConfigAsync(
        platform.env(homeDirectory),
        BACKGROUND_CONTEXT,
        homeDirectory,
        { environment: runtimeEnvironment.env },
        path,
      );
    }
    if (!runtimeEnvironment) {
      const homeDirectory = environment.HOME ?? platform.homeDirectory;
      try {
        await importPiAgent({
          files: platform.env(homeDirectory),
          homeDirectory,
          poHome,
          environment,
          onNotice: (message) => process.stderr.write(`[po] ${message}\n`),
        });
      } catch (error) {
        // No marker was written, so the import runs again next start.
        process.stderr.write(
          `[po] Could not import settings from ~/.pi/agent: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    }
  }

  return { runtimeEnvironment, initializeAgentDirectory, path, localFiles: platform.localFiles };
}
