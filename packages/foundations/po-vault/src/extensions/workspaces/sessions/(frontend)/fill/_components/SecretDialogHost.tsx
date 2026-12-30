import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useState } from 'react';

import { subscribeSecretDialogRequest } from '../../_lib/secretDialogRequest';
import { secretRequest } from '../_lib/secretsApi';
import { SecretDialog } from './SecretDialog';
import { useSecretPicker } from './useSecretPicker';

/**
 * The overlay that owns the secret picker. The composer menu entry unmounts on close, so it only asks;
 * this stays mounted, opens on the ask, and puts the picked reference in the session's draft.
 */
export function SecretDialogHost({ appendComposerDraft }: WebPluginSlotProps) {
  const [open, setOpen] = useState(false);
  useEffect(() => subscribeSecretDialogRequest(() => setOpen(true)), []);
  const insert = useCallback(
    (text: string) => {
      appendComposerDraft(text);
      setOpen(false);
    },
    [appendComposerDraft],
  );
  const picker = useSecretPicker(secretRequest, insert, open);
  return <SecretDialog open={open} onOpenChange={setOpen} {...picker} />;
}
