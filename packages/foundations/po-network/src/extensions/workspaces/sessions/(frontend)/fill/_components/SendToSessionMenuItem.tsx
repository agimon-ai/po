import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { OptionLabel, OptionRow, SendIcon } from '@agimon-ai/po-web-components';

import { requestSendToSession } from '../../_lib/sendToSessionRequest';

/**
 * "Send to session…" in the composer's '+' menu.
 *
 * DESIGN PATTERNS:
 * - Stateless on purpose. The menu unmounts this on close, so the click takes
 *   the draft and publishes it; the dialog lives in the overlay.
 * - Hidden in hosts that cannot list sessions or take the draft.
 */
export function SendToSessionMenuItem({ takeComposerDraft, listSessions }: WebPluginSlotProps) {
  const t = useT();
  if (!takeComposerDraft || !listSessions) return null;
  return (
    <OptionRow
      role="menuitem"
      density="compact"
      data-testid="composer-menu-send-to-session"
      className="w-full text-po-text hover:bg-po-tint-blue"
      onClick={() => requestSendToSession(takeComposerDraft())}
    >
      <SendIcon aria-hidden className="h-3 w-3 shrink-0" />
      <OptionLabel density="compact">{t('session.ui.sendToSessionMenu', 'Send to session…')}</OptionLabel>
    </OptionRow>
  );
}
