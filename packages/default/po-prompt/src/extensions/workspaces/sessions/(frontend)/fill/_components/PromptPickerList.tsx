import { useT } from '@agimon-ai/po-core/web';
import { Button, Input } from '@agimon-ai/po-web-components';

import type { SavedPromptView } from '../../../../../../types/webPrompts';
import { filterPrompts } from '../../_lib/promptsActions';

/**
 * The list-first body of the prompt dialog.
 *
 * DESIGN PATTERNS:
 * - Insertion is the row's large primary target; management actions stay visible.
 * - Rows are separated by hairlines, not boxed, so the list reads as one quiet
 *   column and the mono slash name reads as the command it also is.
 * - Loading, failure and empty states occupy the list instead of looking like a
 *   successfully loaded empty library.
 *
 * AVOID:
 * - Fetching or mutating here. The dialog owns behavior, this owns markup.
 */

export interface PromptPickerListProps {
  prompts: readonly SavedPromptView[];
  filter: string;
  loading: boolean;
  busy: boolean;
  error: string;
  onFilterChange: (filter: string) => void;
  insertDisabled?: boolean;
  onInsert: (prompt: SavedPromptView) => void;
  onEdit: (prompt: SavedPromptView) => void;
  onDelete: (prompt: SavedPromptView) => void;
  onRetry: () => void;
}

export function PromptPickerList(props: PromptPickerListProps) {
  const t = useT();
  const visible = filterPrompts(props.prompts, props.filter);

  return (
    <div data-testid="prompts-picker" className="flex flex-col gap-3">
      <Input
        data-testid="prompts-filter"
        value={props.filter}
        placeholder={t('prompts.ui.filterPrompts', 'Filter prompts')}
        aria-label={t('prompts.ui.filterPrompts', 'Filter prompts')}
        onChange={(event) => props.onFilterChange(event.target.value)}
      />

      {props.loading ? (
        <p data-testid="prompts-loading" className="py-6 text-center text-sm text-po-dim">
          {t('prompts.ui.loadingPrompts', 'Loading prompts…')}
        </p>
      ) : props.error !== '' ? (
        <div className="flex items-center justify-between gap-3 rounded-md border border-po-red/40 p-3">
          <span className="text-sm text-po-red" data-testid="prompts-error">
            {props.error}
          </span>
          <Button variant="outline" size="sm" data-testid="prompts-retry" onClick={props.onRetry}>
            {t('prompts.ui.retry', 'Retry')}
          </Button>
        </div>
      ) : visible.length === 0 ? (
        <p data-testid="prompts-empty" className="py-6 text-center text-sm text-po-dim">
          {props.prompts.length === 0
            ? t(
                'prompts.ui.noSavedPromptsYetNewPromptSavesOneFor',
                'No saved prompts yet. New prompt saves one for later.',
              )
            : t('prompts.ui.nothingMatchesThatFilter', 'Nothing matches that filter')}
        </p>
      ) : null}

      {props.loading || props.error !== '' || visible.length === 0 ? null : (
        <ul className="flex flex-col divide-y divide-po-border-soft border-y border-po-border-soft">
          {visible.map((prompt) => (
            <li
              key={prompt.name}
              data-testid={`prompts-item-${prompt.name}`}
              className="flex min-h-11 items-center gap-1 py-1 text-po-text"
            >
              <Button
                variant="ghost"
                size="md"
                className="h-auto min-w-0 flex-1 flex-col items-start justify-center gap-0.5 px-2 py-1.5 text-left"
                data-testid={`prompts-insert-${prompt.name}`}
                disabled={props.insertDisabled}
                title={t('prompts.ui.chooseAPromptToAddItToYourMessage', 'Choose a prompt to add it to your message')}
                onClick={() => props.onInsert(prompt)}
              >
                <span className="w-full truncate font-mono text-base font-semibold text-po-hi">/{prompt.name}</span>
                <span className="w-full truncate text-sm font-normal text-po-dim">{prompt.description}</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                data-testid={`prompts-edit-${prompt.name}`}
                aria-label={t('prompts.ui.edit', 'Edit /{name}', { name: prompt.name })}
                onClick={() => props.onEdit(prompt)}
              >
                {t('prompts.ui.editLabel', 'Edit')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                data-testid={`prompts-delete-${prompt.name}`}
                aria-label={t('prompts.ui.remove', 'Remove /{name}', { name: prompt.name })}
                disabled={props.busy}
                onClick={() => props.onDelete(prompt)}
              >
                {t('prompts.ui.removeLabel', 'Remove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
