import { type SettingsPanelProps, useT } from '@agimon-ai/po-core/web';

import { useVaultLayers } from './useVaultLayers';
import { VaultLayersView } from './VaultLayersView';

/** The connected layer section of the Vault page. */
export function VaultLayersPanel({
  canManage,
  request,
}: {
  canManage: boolean;
  request: SettingsPanelProps['request'];
}) {
  const t = useT();
  return <VaultLayersView {...useVaultLayers(canManage, request, t)} />;
}
