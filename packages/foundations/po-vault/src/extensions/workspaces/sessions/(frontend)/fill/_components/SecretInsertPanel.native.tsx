import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';

import { secretRequest } from '../_lib/secretsApi.native';
import { SecretInsertView } from './SecretInsertView.native';
import { useSecretPicker } from './useSecretPicker';

/** The Insert sheet page: loads secret names and hands a picked `{{ secrets.NAME }}` to the composer. */
export function SecretInsertPanel({ appendComposerDraft }: WebPluginSlotProps) {
  return <SecretInsertView {...useSecretPicker(secretRequest, appendComposerDraft)} />;
}
