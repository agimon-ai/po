import { useT } from '@agimon-ai/po-core/web';
import { BookmarkPlusIcon, OptionLabel, OptionRow } from '@agimon-ai/po-web-components';

import { requestPromptDialogOpen } from '../../_lib/messagePromptDraft';

/**
 * The library's entry in the composer's '+' menu.
 *
 * DESIGN PATTERNS:
 * - Stateless on purpose. The menu unmounts this on every close, so it owns
 *   the click and nothing else; the dialog and its state live in the overlay.
 * - role="menuitem" overrides OptionRow's listbox default, because this row
 *   sits in a menu rather than in a list of choices over one field.
 *
 * AVOID:
 * - Holding dialog state, loading prompts, or subscribing to anything here.
 */

export function PromptsComposerMenuItem() {
  const t = useT();
  return (
    <OptionRow
      role="menuitem"
      density="compact"
      data-testid="composer-menu-prompts"
      className="w-full text-po-text hover:bg-po-tint-blue"
      onClick={requestPromptDialogOpen}
    >
      <BookmarkPlusIcon className="h-3 w-3 shrink-0" />
      <OptionLabel density="compact">{t('prompts.ui.promptTemplate', 'Prompt template')}</OptionLabel>
    </OptionRow>
  );
}
