import { PO_CONFIG_CONTRACT, type IPoConfigService } from '@agimon-ai/po-config';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { AdmittedModes } from './type';

/**
 * Reads autocompact settings from the host-admitted `po/config` service snapshot.
 * The mounting scope owns the subscription. Each call reads the current snapshot, because a settings save replaces it,
 * and throws while the host has admitted none or after its provider unloads.
 */
export interface AdmittedModesHandle {
  readonly read: AdmittedModes;
  readonly stop: () => void;
}

export function admittedModes(scope: Pick<PoServerScopeService, 'follow'>): AdmittedModesHandle {
  let config: IPoConfigService | undefined;
  const stop = scope.follow(PO_CONFIG_CONTRACT, (service) => {
    config = service;
    return () => {
      if (config === service) config = undefined;
    };
  });
  return {
    read: () => {
      if (!config) throw new Error('Autocompact requires injected session configuration.');
      return config.getSnapshot().settings.modes;
    },
    stop: () => {
      stop();
      config = undefined;
    },
  };
}
