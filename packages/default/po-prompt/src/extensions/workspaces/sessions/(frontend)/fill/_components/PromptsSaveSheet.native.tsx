import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@agimon-ai/po-native-components';
import { useEffect, useState } from 'react';

import { subscribePromptDialogRequest } from '../../_lib/messagePromptDraft.native';
import { type DraftState, EMPTY_DRAFT } from '../../_lib/promptsActions';
import { PromptsInsertPanel } from './PromptsInsertPanel.native';

/**
 * The phone's PromptsDialogHost: always mounted in the session overlay, it owns
 * "Save as prompt" requests and opens the library on the message's text.
 */
export function PromptsSaveSheet({ initialDraft, ...props }: WebPluginSlotProps & { initialDraft?: DraftState }) {
  const t = useT();
  const [draft, setDraft] = useState<DraftState | undefined>(initialDraft);

  useEffect(() => subscribePromptDialogRequest((request) => setDraft(request.draft ?? EMPTY_DRAFT)), []);

  const close = (): void => setDraft(undefined);
  return (
    <Sheet open={draft !== undefined} onOpenChange={(open) => !open && close()}>
      {/* The sheet exists only while a prompt is being saved, so a question arriving never discards it. */}
      <SheetContent keep>
        <SheetHeader>
          <SheetTitle>{t('prompts.ui.prompts', 'Prompts')}</SheetTitle>
        </SheetHeader>
        {draft ? (
          <PromptsInsertPanel
            {...props}
            initialDraft={draft}
            appendComposerDraft={(text) => {
              props.appendComposerDraft?.(text);
              close();
            }}
          />
        ) : null}
      </SheetContent>
    </Sheet>
  );
}
