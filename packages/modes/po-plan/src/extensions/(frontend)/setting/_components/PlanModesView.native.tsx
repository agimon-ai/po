import { useT } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  fontOf,
  Input,
  KebabIcon,
  ListRow,
  Panel,
  SectionLabel,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Textarea,
  TrashIcon,
} from '@agimon-ai/po-native-components';
import { Fragment } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { PlanModeDraft, PlanModeDraftErrors, PlanModeEntry } from '../../../../types/planModes';

export type PlanModesNativeDialog =
  | { kind: 'add' }
  | { kind: 'edit'; mode: PlanModeEntry }
  | { kind: 'remove'; mode: PlanModeEntry };

export interface PlanModesNativeViewProps {
  /** Host modes on this computer. Absent while loading. */
  modes?: readonly PlanModeEntry[];
  hidden?: readonly string[];
  loadFailed?: boolean;
  stale?: boolean;
  dialog?: PlanModesNativeDialog;
  draft: PlanModeDraft;
  errors?: PlanModeDraftErrors;
  /** The file changed since the sheet opened; the draft is kept. */
  conflict?: boolean;
  /** The save or removal failed for another reason; the draft is kept. */
  failed?: boolean;
  busy?: boolean;
  /** Story only: open one row's menu. */
  openMenu?: string;
  onAdd: () => void;
  onEdit: (mode: PlanModeEntry) => void;
  onRemove: (mode: PlanModeEntry) => void;
  onDraftChange: (draft: PlanModeDraft) => void;
  onSubmit: () => void;
  onCancel: () => void;
  onReload: () => void;
  onRetry: () => void;
}

/** Settings > Plan modes on the phone: host modes only. Workspace modes are managed on the web. */
export function PlanModesNativeView(props: PlanModesNativeViewProps) {
  const t = useT();
  const { modes, hidden = [], loadFailed, stale, busy } = props;
  return (
    <View style={styles.page}>
      <Text style={styles.dim}>
        {t(
          'plan.ui.hostModesDescription',
          'A mode gives Plan your own brief, such as how to review code. Modes here reach every session on this computer. Plan stays read-only and still asks you before implementation.',
        )}
      </Text>
      <View style={styles.section}>
        <SectionLabel>{t('plan.ui.planModes', 'Plan modes')}</SectionLabel>
        {loadFailed ? (
          <EmptyState
            tone="error"
            title={t('plan.ui.modesLoadFailed', "Couldn't load plan modes")}
            description={t('plan.ui.modesLoadFailedHint', 'Sessions still offer Normal.')}
            action={{ label: t('plan.ui.tryAgain', 'Try again'), onAction: props.onRetry }}
          />
        ) : modes === undefined ? (
          <Text accessibilityLiveRegion="polite" style={styles.dim}>
            {t('plan.ui.loadingModes', 'Loading plan modes')}
          </Text>
        ) : (
          <>
            <Panel>
              <ListRow
                title={t('mode.plan.normal', 'Normal')}
                description={t('plan.ui.normalHint', 'Plans a change step by step.')}
                trailing={<Badge>{t('plan.ui.builtIn', 'Built in')}</Badge>}
              />
              {modes.map((mode) => (
                <Fragment key={mode.id}>
                  <View style={styles.separator} />
                  <ListRow
                    title={
                      <Text numberOfLines={1} style={styles.title}>
                        {mode.label}
                        <Text style={styles.id}> {mode.id}</Text>
                      </Text>
                    }
                    description={mode.description}
                    trailing={
                      <DropdownMenu defaultOpen={props.openMenu === mode.id}>
                        <DropdownMenuTrigger
                          variant="ghost"
                          size="icon-md"
                          disabled={busy}
                          accessibilityLabel={t('plan.ui.actionsFor', 'Actions for {mode}', { mode: mode.label })}
                        >
                          <KebabIcon size={18} color="dim" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent>
                          <DropdownMenuItem onSelect={() => props.onEdit(mode)}>
                            <Text style={styles.option}>{t('plan.ui.edit', 'Edit')}</Text>
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem variant="destructive" onSelect={() => props.onRemove(mode)}>
                            <TrashIcon size={16} color="red" />
                            <Text style={styles.destructive}>{t('plan.ui.remove', 'Remove')}</Text>
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    }
                  />
                </Fragment>
              ))}
            </Panel>
            {modes.length === 0 ? (
              <Text style={styles.dim}>
                {t(
                  'plan.ui.noCustomModesHint',
                  'Add one to plan your way, such as a code review or an architecture comparison.',
                )}
              </Text>
            ) : null}
            <Button variant="primary" size="lg" disabled={busy} onPress={props.onAdd}>
              {t('plan.ui.addMode', 'Add mode')}
            </Button>
          </>
        )}
        {stale ? (
          <Text style={styles.dim}>
            {t(
              'plan.ui.modesStale',
              "Po couldn't reread the config, so this is the last list it read. Sessions keep using it.",
            )}
          </Text>
        ) : null}
        {hidden.length > 0 ? (
          <Text style={styles.dim}>
            {t('plan.ui.modesHidden', 'Plan offers 30 modes at most. Not offered: {ids}.', { ids: hidden.join(', ') })}
          </Text>
        ) : null}
      </View>
      <PlanModeSheets {...props} />
    </View>
  );
}

function PlanModeSheets({
  dialog,
  draft,
  errors = {},
  conflict,
  failed,
  busy,
  onDraftChange,
  onSubmit,
  onCancel,
  onReload,
}: PlanModesNativeViewProps) {
  const t = useT();
  const editing = dialog?.kind === 'add' || dialog?.kind === 'edit' ? dialog : undefined;
  const removing = dialog?.kind === 'remove' ? dialog : undefined;
  const blank = draft.id.trim() === '' || draft.label.trim() === '' || draft.brief.trim() === '';
  const field = (name: keyof PlanModeDraft, label: string, hint?: string) => {
    const message = errors[name];
    const shared = {
      accessibilityLabel: label,
      value: draft[name],
      disabled: busy || (name === 'id' && editing?.kind === 'edit'),
      invalid: message !== undefined,
      onChangeText: (value: string) => onDraftChange({ ...draft, [name]: value }),
    };
    return (
      <View style={styles.field}>
        <Text style={styles.label}>{label}</Text>
        {name === 'brief' ? (
          <Textarea rows={8} {...shared} />
        ) : (
          <Input
            {...shared}
            autoCapitalize={name === 'id' ? 'none' : 'sentences'}
            autoCorrect={name !== 'id'}
            style={name === 'id' ? styles.mono : undefined}
          />
        )}
        {message ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {message}
          </Text>
        ) : hint ? (
          <Text style={styles.dim}>{hint}</Text>
        ) : null}
      </View>
    );
  };
  return (
    <>
      <Sheet open={editing !== undefined} onOpenChange={(open) => (open ? undefined : onCancel())}>
        <SheetContent
          keep
          footer={
            <SheetFooter>
              <Button onPress={onCancel}>{t('plan.ui.cancel', 'Cancel')}</Button>
              {conflict ? <Button onPress={onReload}>{t('plan.ui.reload', 'Reload')}</Button> : null}
              <Button variant="primary" disabled={busy || blank} onPress={onSubmit}>
                {busy ? t('plan.ui.saving', 'Saving') : t('plan.ui.saveMode', 'Save mode')}
              </Button>
            </SheetFooter>
          }
        >
          <SheetHeader>
            <SheetTitle>
              {editing?.kind === 'edit'
                ? t('plan.ui.editMode', 'Edit {mode}', { mode: editing.mode.label })
                : t('plan.ui.newMode', 'New plan mode')}
            </SheetTitle>
          </SheetHeader>
          <SheetBody>
            <SheetDescription>{t('plan.ui.editorHostHint', 'Saved in config.yaml on this computer.')}</SheetDescription>
            {conflict ? (
              <Text accessibilityRole="alert" style={styles.notice}>
                {t(
                  'plan.ui.modeConflict',
                  'The config changed since you opened this, so nothing was saved. Your draft is kept. Reload to see the change, then save again.',
                )}
              </Text>
            ) : null}
            {failed ? (
              <Text accessibilityRole="alert" style={styles.error}>
                {t('plan.ui.modeSaveFailed', "Po couldn't save this mode just now. Your draft is kept.")}
              </Text>
            ) : null}
            {field(
              'id',
              t('plan.ui.modeId', 'Id'),
              t('plan.ui.modeIdHint', 'Lowercase letters, digits and dashes, such as code-review.'),
            )}
            {field('label', t('plan.ui.modeLabel', 'Label'))}
            {field(
              'description',
              t('plan.ui.modeDescription', 'Description'),
              t('plan.ui.modeDescriptionHint', 'Optional. Shown under the label in the picker.'),
            )}
            {field(
              'brief',
              t('plan.ui.modeBrief', 'Brief'),
              t(
                'plan.ui.modeBriefHint',
                'How Plan should think in this mode. Plan stays read-only and asks you before implementation whatever the brief says.',
              ),
            )}
          </SheetBody>
        </SheetContent>
      </Sheet>

      <Dialog open={removing !== undefined} onOpenChange={(open) => (open ? undefined : onCancel())}>
        <DialogContent width="sm">
          <DialogHeader>
            <DialogTitle>
              {removing ? t('plan.ui.removeMode', 'Remove {mode}?', { mode: removing.mode.label }) : ''}
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              {t(
                'plan.ui.removeModeHint',
                'Sessions planning with it keep Plan on and plan as normal. You can add it again later.',
              )}
            </DialogDescription>
            {failed ? (
              <Text accessibilityRole="alert" style={styles.error}>
                {t('plan.ui.removeFailed', "Po couldn't remove this mode just now, so nothing changed.")}
              </Text>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button onPress={onCancel}>{t('plan.ui.cancel', 'Cancel')}</Button>
            <Button variant="danger" disabled={busy} onPress={onSubmit}>
              {busy ? t('plan.ui.removing', 'Removing') : t('plan.ui.remove', 'Remove')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const styles = StyleSheet.create((theme) => ({
  page: { gap: theme.spacing(6) },
  section: { gap: theme.spacing(3) },
  field: { gap: theme.spacing(1.5) },
  separator: { height: 1, backgroundColor: theme.colors['border-soft'] },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  id: { fontFamily: fontOf(theme.fontFamily.mono), fontWeight: '400', color: theme.colors.dim },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  mono: { fontFamily: fontOf(theme.fontFamily.mono) },
  option: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  destructive: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.red,
  },
  notice: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.hi,
    borderWidth: 1,
    borderColor: theme.colors.yellow,
    borderRadius: theme.borderRadius.md,
    padding: theme.spacing(3),
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
}));
