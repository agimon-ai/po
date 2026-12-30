import { useT } from '@agimon-ai/po-core/web';

import { api } from '../../../../../generated/client';
import type { EnvironmentSlotProps } from '../../../../types/environmentSlot';
import { EnvironmentView } from './EnvironmentView';
import { isEnvironmentSlot, useEnvironmentSettings } from './useEnvironmentSettings';
export function EnvironmentPanel(props: unknown) {
  if (!isEnvironmentSlot(props)) return null;
  return <Panel {...props} />;
}
function Panel(props: EnvironmentSlotProps) {
  const model = useEnvironmentSettings(props, useT(), api.host);
  return <EnvironmentView model={model} />;
}
