import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  Textarea,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type { PlanModeDraft, PlanModeDraftErrors, PlanModeEntry, PlanModeScope } from '../../../../types/planModes';

export interface PlanModeEditorProps {
  open: boolean;
  scope: PlanModeScope;
  /** True when editing an existing mode: its id is fixed. */
  existing?: boolean;
  draft: PlanModeDraft;
  errors?: PlanModeDraftErrors;
  /** The file changed since this page read it; the draft is kept. */
  conflict?: boolean;
  /** The save failed for another reason; the draft is kept. */
  saveFailed?: boolean;
  saving?: boolean;
  onOpenChange: (open: boolean) => void;
  onDraftChange: (draft: PlanModeDraft) => void;
  onSubmit: () => void;
  onReload?: () => void;
}

const FIELD_HINT_CLASS = 'text-sm text-po-dim';
const FIELD_ERROR_CLASS = 'text-sm text-po-red';

/** Add or edit one plan mode. Every failure keeps what the person typed. */
export function PlanModeEditor({
  open,
  scope,
  existing,
  draft,
  errors = {},
  conflict,
  saveFailed,
  saving,
  onOpenChange,
  onDraftChange,
  onSubmit,
  onReload,
}: PlanModeEditorProps) {
  const t = useT();
  const set = (field: keyof PlanModeDraft) => (value: string) => onDraftChange({ ...draft, [field]: value });
  const blank = draft.id.trim() === '' || draft.label.trim() === '' || draft.brief.trim() === '';
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent width="lg" aria-describedby="plan-mode-editor-description">
        <DialogHeader dismissible closeLabel={t('plan.ui.closeDialog', 'Close')}>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <DialogTitle>
              {existing
                ? t('plan.ui.editMode', 'Edit {mode}', { mode: draft.label })
                : t('plan.ui.newMode', 'New plan mode')}
            </DialogTitle>
            <DialogDescription id="plan-mode-editor-description">
              {scope === 'host'
                ? t('plan.ui.editorHostHint', 'Saved in config.yaml on this computer.')
                : t('plan.ui.editorWorkspaceHint', "Saved in this repository's .po/config.yaml.")}
            </DialogDescription>
          </div>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          <DialogBody className="gap-4 px-4 py-4 sm:px-5 sm:py-5">
            {conflict ? (
              <p role="alert" className="rounded-md border border-po-yellow/40 px-3 py-2 text-sm text-po-hi">
                {t(
                  'plan.ui.modeConflict',
                  'The config changed since you opened this, so nothing was saved. Your draft is kept. Reload to see the change, then save again.',
                )}
              </p>
            ) : null}
            {saveFailed ? (
              <p role="alert" className={FIELD_ERROR_CLASS}>
                {t('plan.ui.modeSaveFailed', "Po couldn't save this mode just now. Your draft is kept.")}
              </p>
            ) : null}
            <Field
              id="plan-mode-id"
              label={t('plan.ui.modeId', 'Id')}
              hint={t('plan.ui.modeIdHint', 'Lowercase letters, digits and dashes, such as code-review.')}
              error={errors.id}
            >
              <Input
                id="plan-mode-id"
                className="font-mono"
                value={draft.id}
                maxLength={32}
                readOnly={existing}
                required
                aria-invalid={errors.id !== undefined}
                aria-describedby="plan-mode-id-hint"
                onChange={(event) => set('id')(event.target.value)}
              />
            </Field>
            <Field id="plan-mode-label" label={t('plan.ui.modeLabel', 'Label')} error={errors.label}>
              <Input
                id="plan-mode-label"
                value={draft.label}
                maxLength={48}
                required
                aria-invalid={errors.label !== undefined}
                aria-describedby={errors.label ? 'plan-mode-label-hint' : undefined}
                onChange={(event) => set('label')(event.target.value)}
              />
            </Field>
            <Field
              id="plan-mode-description"
              label={t('plan.ui.modeDescription', 'Description')}
              hint={t('plan.ui.modeDescriptionHint', 'Optional. Shown under the label in the picker.')}
              error={errors.description}
            >
              <Input
                id="plan-mode-description"
                value={draft.description}
                maxLength={240}
                aria-invalid={errors.description !== undefined}
                aria-describedby="plan-mode-description-hint"
                onChange={(event) => set('description')(event.target.value)}
              />
            </Field>
            <Field
              id="plan-mode-brief"
              label={t('plan.ui.modeBrief', 'Brief')}
              hint={t(
                'plan.ui.modeBriefHint',
                'How Plan should think in this mode. Plan stays read-only and asks you before implementation whatever the brief says.',
              )}
              error={errors.brief}
            >
              <Textarea
                id="plan-mode-brief"
                rows={8}
                value={draft.brief}
                required
                aria-invalid={errors.brief !== undefined}
                aria-describedby="plan-mode-brief-hint"
                onChange={(event) => set('brief')(event.target.value)}
              />
            </Field>
          </DialogBody>
          <DialogFooter variant="bar" className="justify-end">
            <div className="flex shrink-0 items-center gap-2 py-1.5">
              <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                {t('plan.ui.cancel', 'Cancel')}
              </Button>
              {conflict && onReload ? (
                <Button type="button" variant="outline" size="sm" onClick={onReload}>
                  {t('plan.ui.reload', 'Reload')}
                </Button>
              ) : null}
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={blank || saving}
                aria-busy={saving || undefined}
              >
                {t('plan.ui.saveMode', 'Save mode')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Field({
  id,
  label,
  hint,
  error,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error || hint ? (
        <p id={`${id}-hint`} className={error ? FIELD_ERROR_CLASS : FIELD_HINT_CLASS}>
          {error ?? hint}
        </p>
      ) : null}
    </div>
  );
}

export interface RemovePlanModeDialogProps {
  open: boolean;
  mode: PlanModeEntry;
  removing?: boolean;
  /** The removal failed; nothing changed. */
  failed?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}

/** Confirms a removal and says what sessions get afterwards. */
export function RemovePlanModeDialog({
  open,
  mode,
  removing,
  failed,
  onOpenChange,
  onConfirm,
}: RemovePlanModeDialogProps) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent width="sm" aria-describedby="remove-plan-mode-description">
        <DialogHeader dismissible closeLabel={t('plan.ui.closeDialog', 'Close')}>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <DialogTitle>{t('plan.ui.removeMode', 'Remove {mode}?', { mode: mode.label })}</DialogTitle>
            <DialogDescription id="remove-plan-mode-description">
              {mode.overridesHost
                ? t(
                    'plan.ui.removeOverrideHint',
                    'Sessions in this workspace go back to the {id} mode from this computer.',
                    { id: mode.id },
                  )
                : t(
                    'plan.ui.removeModeHint',
                    'Sessions planning with it keep Plan on and plan as normal. You can add it again later.',
                  )}
            </DialogDescription>
          </div>
        </DialogHeader>
        {failed ? (
          <DialogBody className="px-4 py-3 sm:px-5">
            <p role="alert" className={FIELD_ERROR_CLASS}>
              {t('plan.ui.removeFailed', "Po couldn't remove this mode just now, so nothing changed.")}
            </p>
          </DialogBody>
        ) : null}
        <DialogFooter variant="bar" className="justify-end">
          <div className="flex shrink-0 items-center gap-2 py-1.5">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              {t('plan.ui.cancel', 'Cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              disabled={removing}
              aria-busy={removing || undefined}
              onClick={onConfirm}
            >
              {t('plan.ui.remove', 'Remove')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
