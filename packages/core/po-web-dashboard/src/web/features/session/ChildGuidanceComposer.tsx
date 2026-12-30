import { useT } from '@agimon-ai/po-core/web';
import { Button, SendIcon, Textarea } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import type { RefObject } from 'react';

import {
  childDraftKey,
  childDraftStore,
  emptyChildDraft,
  sendChildGuidance,
  updateChildDraft,
  type ChildSteer,
  type DraftScope,
} from '../../stores/childDraftStore';

export function ChildGuidanceComposer({
  steer,
  scope,
  quiet,
  locked,
  inputRef,
  refreshFrom,
  onRefreshFrom,
  onEscape,
}: {
  steer: ChildSteer;
  scope: DraftScope;
  refreshFrom?: string;
  onRefreshFrom?: (key?: string) => void;
  quiet: boolean;
  locked: boolean;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  onEscape: () => void;
}) {
  const t = useT();
  const key = childDraftKey(scope);
  const draft = useStore(childDraftStore, (state) => state.get(key)?.draft ?? emptyChildDraft);
  // Only a refresh requested here may offer a previous draft. Never send or retarget it automatically.
  const prior = useStore(childDraftStore, (state) =>
    refreshFrom && refreshFrom !== key ? state.get(refreshFrom) : undefined,
  );
  const canTransfer =
    prior?.draft.conflict &&
    prior.scope.target.kind === 'yaml-step' &&
    scope.target.kind === 'yaml-step' &&
    prior.scope.target.hostId === scope.target.hostId &&
    prior.scope.ownerSessionId === scope.ownerSessionId &&
    prior.scope.generation === scope.generation;
  const disabled = locked || !!steer.disabledReason || draft.pending || !!draft.held || draft.conflict;
  const submit = () => {
    if (!disabled)
      void sendChildGuidance(scope, steer, t('webDashboard.child.uncertain', 'Delivery could not be confirmed.'));
  };
  const send = t('webDashboard.child.send', 'Send');
  return (
    <div className="mx-auto w-full max-w-[960px] shrink-0 px-3 pb-3">
      {canTransfer && prior ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="max-h-24 w-full overflow-auto whitespace-pre-wrap break-words text-po-dim">
            {prior.draft.text}
          </p>
          <Button
            disabled={disabled || !!draft.text}
            onClick={() => {
              updateChildDraft(scope, { text: prior.draft.text });
              onRefreshFrom?.();
            }}
          >
            {t('webDashboard.child.transfer', 'Copy draft to current step')}
          </Button>
          <Button variant="ghost" onClick={() => onRefreshFrom?.()}>
            {t('webDashboard.child.dismiss', 'Dismiss')}
          </Button>
        </div>
      ) : null}
      {draft.notice ? (
        <p role="status" className="py-2 text-base text-po-hi">
          {draft.notice}
        </p>
      ) : null}
      {draft.held ? (
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <p className="max-h-24 w-full overflow-auto whitespace-pre-wrap break-words text-po-dim">{draft.held}</p>
          <Button
            disabled={locked}
            onClick={() => updateChildDraft(scope, { text: draft.held, held: undefined, notice: undefined })}
          >
            {t('webDashboard.child.copy', 'Copy to draft')}
          </Button>
          <Button
            disabled={locked}
            variant="ghost"
            onClick={() => updateChildDraft(scope, { held: undefined, notice: undefined })}
          >
            {t('webDashboard.child.dismiss', 'Dismiss')}
          </Button>
        </div>
      ) : null}
      {draft.conflict && steer.onRefreshConflict ? (
        <Button
          disabled={locked}
          onClick={() => {
            onRefreshFrom?.(key);
            void steer.onRefreshConflict?.();
          }}
        >
          {t('webDashboard.child.refresh', 'Refresh run')}
        </Button>
      ) : null}
      <div
        className={
          quiet
            ? 'flex items-end gap-2 rounded-2xl border border-po-border bg-po-panel p-2 pl-4 shadow-sm transition-colors focus-within:border-po-blue/60 focus-within:ring-2 focus-within:ring-po-blue/10'
            : 'flex items-end gap-2 rounded-xl border border-po-border bg-po-rail p-2'
        }
      >
        <Textarea
          ref={inputRef}
          variant="bare"
          rows={quiet ? 1 : 2}
          className={quiet ? 'max-h-40 min-h-8 min-w-0 flex-1 field-sizing-content py-1.5 leading-5' : 'min-w-0 flex-1'}
          aria-label={steer.placeholder}
          placeholder={steer.placeholder}
          disabled={disabled}
          value={draft.text}
          onChange={(e) => updateChildDraft(scope, { text: e.currentTarget.value })}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === 'Escape' && !draft.text) {
              e.stopPropagation();
              onEscape();
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <Button
          variant="primary"
          size={quiet ? 'icon-md' : 'md'}
          className={quiet ? 'rounded-full' : undefined}
          aria-label={send}
          disabled={disabled || !draft.text.trim()}
          loading={draft.pending}
          onClick={submit}
        >
          {quiet ? <SendIcon className="h-4 w-4" /> : send}
        </Button>
      </div>
      <p className="text-sm text-po-dim">
        {steer.disabledReason ??
          steer.hint ??
          (quiet ? null : t('webDashboard.child.hint', 'Enter to send, Shift+Enter for a new line'))}
      </p>
    </div>
  );
}
