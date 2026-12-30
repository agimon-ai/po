import { useT } from '@agimon-ai/po-core/web';
import { LockIcon, OptionLabel, OptionRow } from '@agimon-ai/po-web-components';

import { requestSecretDialogOpen } from '../../_lib/secretDialogRequest';

/** The composer '+' menu's Secret entry. Stateless: the menu unmounts it on close, the overlay owns the dialog. */
export function SecretComposerMenuItem() {
  const t = useT();
  return (
    <OptionRow
      role="menuitem"
      density="compact"
      data-testid="composer-menu-secret"
      className="w-full text-po-text hover:bg-po-tint-blue"
      onClick={requestSecretDialogOpen}
    >
      <LockIcon className="h-3 w-3 shrink-0" />
      <OptionLabel density="compact">{t('vault.ui.secret', 'Secret')}</OptionLabel>
    </OptionRow>
  );
}
