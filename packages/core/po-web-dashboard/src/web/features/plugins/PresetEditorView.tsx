import { useT } from '@agimon-ai/po-core/web';
import {
  BoxIcon,
  Button,
  cn,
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
  DropdownMenuTrigger,
  EmptyState,
  Input,
  KebabIcon,
  SettingsCard,
  SettingsNote,
  Skeleton,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef } from 'react';

import type { PluginEntry, PluginScope, PresetSummary } from '../../../types/plugins';
import { ScopeSwitch } from '../../components/ScopeSwitch';

/** A rename or delete Po refused because something still points at the preset. */
export interface BlockedPresetChange {
  action: 'rename' | 'delete';
  preset: string;
  /** Plain lines: "Default for the sample-site workspace". */
  references: readonly string[];
}

export interface PresetEditorViewProps {
  scope: PluginScope;
  scopes: readonly PluginScope[];
  onScopeChange: (scope: PluginScope) => void;
  presets: readonly PresetSummary[];
  plugins: readonly PluginEntry[];
  status: 'loading' | 'ready' | 'error';
  error?: string;
  onRetry?: () => void;
  /** Set while the name form is open: a new preset, or a new name for `renaming`. */
  draft?: { name: string; error?: string; renaming?: string };
  onDraftChange: (name: string) => void;
  onStartCreate: () => void;
  onCreate: () => void;
  onCancelCreate: () => void;
  onRename: (preset: string) => void;
  onDelete: (preset: string) => void;
  sandboxFeedback?: { name: string; ok: boolean; message: string } | undefined;
  onInstallSandbox?: (name: string, plugin: string, version: string) => Promise<void>;
  onMakeDefault: (preset: string) => void;
  onOpenPlugin: (plugin: PluginEntry) => void;
  blocked?: BlockedPresetChange;
  onDismissBlocked: () => void;
  /** The preset waiting for the person to confirm its deletion. */
  deleting?: string;
  onConfirmDelete?: () => void;
  onCancelDelete?: () => void;
  /** The file changed under the page; Po reloaded it. */
  conflict?: boolean;
  offline?: boolean;
  /** Hide the inline scope switch when the page header already hosts it. */
  hideScopeSwitch?: boolean;
  /** Preset name to highlight and scroll into view (e.g. from a version-clash link). */
  highlightedPreset?: string;
}

/** Presets: named groups of plugins, for this computer or for one workspace. */
export function PresetEditorView(props: PresetEditorViewProps) {
  const t = useT();
  const { presets, status } = props;
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {!props.hideScopeSwitch && (
        <ScopeSwitch scope={props.scope} scopes={props.scopes} onScopeChange={props.onScopeChange} />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-3xl font-semibold">{t('webDashboard.plugins.presets', 'Presets')}</h1>
        {/* With no presets yet the empty card offers New preset, the view's one primary. */}
        {status === 'ready' && presets.length === 0 ? null : (
          <Button variant="primary" disabled={props.offline || props.draft !== undefined} onClick={props.onStartCreate}>
            {t('webDashboard.presets.new', 'New preset')}
          </Button>
        )}
      </div>
      <p>
        {props.scope.kind === 'workspace'
          ? t('webDashboard.presets.workspaceIntro', 'Choose which plugins start together in {workspace}.', {
              workspace: props.scope.label,
            })
          : t('webDashboard.presets.userIntro', 'Choose which plugins start together on {host}.', {
              host: props.scope.host,
            })}
      </p>
      {props.conflict ? (
        <SettingsNote role="status" className="rounded-md border border-po-border bg-po-panel px-4 py-3">
          {t(
            'webDashboard.presets.conflict',
            'Your presets changed somewhere else, so Po reloaded them. Make your change again.',
          )}
        </SettingsNote>
      ) : null}

      {props.draft ? <NewPresetForm {...props} draft={props.draft} /> : null}

      {status === 'loading' ? (
        <div
          aria-busy="true"
          aria-label={t('webDashboard.presets.loading', 'Loading presets')}
          className="flex flex-col gap-3"
        >
          <Skeleton className="h-28 rounded-lg" />
          <Skeleton className="h-28 rounded-lg" />
        </div>
      ) : status === 'error' ? (
        <EmptyState
          tone="error"
          title={t('webDashboard.presets.loadFailed', "Presets didn't load")}
          description={props.error ?? t('webDashboard.plugins.unreachable', 'Po could not reach the host.')}
          {...(props.onRetry === undefined
            ? {}
            : { action: { label: t('webDashboard.common.retry', 'Retry'), onAction: props.onRetry } })}
        />
      ) : presets.length === 0 ? (
        <EmptyState
          icon={<BoxIcon />}
          title={t('webDashboard.presets.emptyTitle', 'No presets here yet')}
          description={
            props.scope.kind === 'workspace'
              ? t(
                  'webDashboard.presets.emptyWorkspace',
                  '{workspace} uses the presets on {host}. Make one to give this workspace its own.',
                  { workspace: props.scope.label, host: props.scope.host },
                )
              : t('webDashboard.presets.emptyHost', 'Make a preset to group the plugins you use together.')
          }
          action={{
            label: t('webDashboard.presets.new', 'New preset'),
            onAction: props.onStartCreate,
            disabled: props.offline || props.draft !== undefined,
          }}
        />
      ) : (
        <ul aria-label={t('webDashboard.plugins.presets', 'Presets')}>
          {presets.map((preset) => (
            <li key={preset.name}>
              <PresetRow preset={preset} {...props} />
              {props.onInstallSandbox && props.scope.kind === 'host' && (
                <details className="py-2">
                  <summary className="cursor-pointer text-sm">
                    {t('webDashboard.presets.sandbox', 'Add a sandbox plugin to {name}', { name: preset.name })}
                  </summary>
                  <form
                    className="flex flex-wrap items-end gap-3 py-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      const data = new FormData(event.currentTarget);
                      const text = (name: string) => {
                        const value = data.get(name);
                        return typeof value === 'string' ? value : '';
                      };
                      void props.onInstallSandbox?.(preset.name, text('plugin'), text('version'));
                    }}
                  >
                    <label>
                      {t('webDashboard.presets.pluginName', 'Published plugin name')}
                      <Input name="plugin" required pattern="[a-z][a-z0-9\x2d]{0,63}" disabled={props.offline} />
                    </label>
                    <label>
                      {t('webDashboard.presets.pluginVersion', 'Exact version')}
                      <Input
                        name="version"
                        required
                        pattern="[0-9]{1,5}[.][0-9]{1,5}[.][0-9]{1,5}"
                        placeholder="1.0.0"
                        disabled={props.offline}
                      />
                    </label>
                    <Button type="submit" variant="primary" disabled={props.offline}>
                      {t('webDashboard.presets.installSandbox', 'Add to {name}', { name: preset.name })}
                    </Button>
                  </form>
                  {props.sandboxFeedback?.name === preset.name && (
                    <p role={props.sandboxFeedback.ok ? 'status' : 'alert'}>{props.sandboxFeedback.message}</p>
                  )}
                </details>
              )}
            </li>
          ))}
        </ul>
      )}

      {props.scope.kind === 'workspace' && (
        <p className="text-po-dim">
          {t(
            'webDashboard.presets.shadowNote',
            'A workspace preset replaces a user preset with the same name here only.',
          )}
        </p>
      )}
      <BlockedDialog blocked={props.blocked} onDismiss={props.onDismissBlocked} />
      <DeleteDialog preset={props.deleting} onConfirm={props.onConfirmDelete} onCancel={props.onCancelDelete} />
    </div>
  );
}

function NewPresetForm({
  draft,
  onDraftChange,
  onCreate,
  onCancelCreate,
}: PresetEditorViewProps & { draft: NonNullable<PresetEditorViewProps['draft']> }) {
  const t = useT();
  return (
    <SettingsCard>
      <form
        className="flex flex-col gap-3 px-5 py-4"
        onSubmit={(event) => {
          event.preventDefault();
          onCreate();
        }}
      >
        <label htmlFor="new-preset-name" className="text-base font-medium text-po-hi">
          {draft.renaming
            ? t('webDashboard.presets.newName', 'New name for {name}', { name: draft.renaming })
            : t('webDashboard.presets.name', 'Name')}
        </label>
        <Input
          id="new-preset-name"
          autoFocus
          value={draft.name}
          placeholder={t('webDashboard.presets.namePlaceholder', 'Writing')}
          aria-invalid={draft.error ? true : undefined}
          aria-describedby={draft.error ? 'new-preset-error' : 'new-preset-hint'}
          onChange={(event) => onDraftChange(event.target.value)}
          className="w-full sm:w-72"
        />
        {draft.error ? (
          <span id="new-preset-error" className="text-sm text-po-red">
            {draft.error}
          </span>
        ) : (
          <span id="new-preset-hint" className="text-sm text-po-dim">
            {draft.renaming
              ? t('webDashboard.presets.renameHint', 'Its plugins stay as they are.')
              : t('webDashboard.presets.createHint', 'It starts empty. Add plugins from their pages.')}
          </span>
        )}
        <div className="flex gap-2">
          <Button type="submit" variant="primary">
            {draft.renaming ? t('webDashboard.presets.rename', 'Rename') : t('webDashboard.presets.create', 'Create')}
          </Button>
          <Button type="button" variant="ghost" onClick={onCancelCreate}>
            {t('webDashboard.common.cancel', 'Cancel')}
          </Button>
        </div>
      </form>
    </SettingsCard>
  );
}

function PresetRow({
  preset,
  plugins,
  scope,
  offline,
  highlightedPreset,
  onRename,
  onDelete,
  onMakeDefault,
  onOpenPlugin,
}: PresetEditorViewProps & { preset: PresetSummary }) {
  const t = useT();
  const rowRef = useRef<HTMLDivElement>(null);
  const highlighted = highlightedPreset !== undefined && preset.name === highlightedPreset;
  useEffect(() => {
    if (highlighted) rowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [highlighted]);
  const members = preset.pluginIds
    .map((id) => plugins.find((plugin) => plugin.id === id))
    .filter((plugin): plugin is PluginEntry => plugin !== undefined);
  const count = preset.pluginIds.length;
  return (
    <div
      ref={rowRef}
      className={cn(
        'flex min-h-14 items-center justify-between gap-3 border-b border-po-border-soft py-3',
        highlighted && 'ring-1 ring-po-yellow',
      )}
    >
      <div className="min-w-0 break-words">
        <div className="font-semibold text-po-hi">{preset.name}</div>
        <p className="text-sm text-po-dim">
          {preset.inherited
            ? t('webDashboard.presets.inherited', 'From {host}. {description}', {
                host: scope.host,
                description: preset.description,
              })
            : preset.overridesHost
              ? t(
                  'webDashboard.presets.overrides',
                  'Replaces the {host} preset of the same name in this workspace. {description}',
                  { host: scope.host, description: preset.description },
                )
              : preset.description}
        </p>
      </div>
      {preset.isDefault && (
        <span className="text-sm text-po-green">{t('webDashboard.presets.default', 'Default')}</span>
      )}
      <span className="text-sm text-po-dim">
        {count === 1
          ? t('webDashboard.presets.onePlugin', '1 plugin')
          : t('webDashboard.presets.pluginCount', '{count} plugins', { count })}
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            className="min-h-11 min-w-11"
            aria-label={t('webDashboard.presets.actions', '{name} actions', { name: preset.name })}
            disabled={offline || (preset.isDefault && preset.inherited && members.length === 0)}
          >
            <KebabIcon aria-hidden className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {preset.isDefault ? null : (
            <DropdownMenuItem onSelect={() => onMakeDefault(preset.name)}>
              {scope.kind === 'host'
                ? t('webDashboard.presets.makeDefault', 'Make default')
                : t('webDashboard.presets.makeDefaultHere', 'Make default here')}
            </DropdownMenuItem>
          )}
          {preset.inherited ? null : (
            <>
              <DropdownMenuItem onSelect={() => onRename(preset.name)}>
                {t('webDashboard.presets.rename', 'Rename')}
              </DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onDelete(preset.name)} className="text-po-red">
                {t('webDashboard.presets.delete', 'Delete')}
              </DropdownMenuItem>
            </>
          )}
          {members.map((plugin) => (
            <DropdownMenuItem key={plugin.id} onSelect={() => onOpenPlugin(plugin)}>
              {t('webDashboard.presets.openPlugin', 'Open {name}', { name: plugin.name })}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function BlockedDialog({ blocked, onDismiss }: { blocked?: BlockedPresetChange; onDismiss: () => void }) {
  const t = useT();
  return (
    <Dialog open={blocked !== undefined} onOpenChange={(open) => (open ? undefined : onDismiss())}>
      {blocked ? (
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t('webDashboard.presets.inUse', '{name} is still in use', { name: blocked.preset })}
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription className="text-base text-po-text">
              {blocked.action === 'rename'
                ? t(
                    'webDashboard.presets.blockedRename',
                    "Po can't rename it while these point at it. Change them first, then try again.",
                  )
                : t(
                    'webDashboard.presets.blockedDelete',
                    "Po can't delete it while these point at it. Change them first, then try again.",
                  )}
            </DialogDescription>
            <ul className="flex list-disc flex-col gap-1 pl-5 text-base text-po-text">
              {blocked.references.map((reference) => (
                <li key={reference}>{reference}</li>
              ))}
            </ul>
          </DialogBody>
          <DialogFooter className="px-4 pb-4">
            <Button variant="primary" onClick={onDismiss}>
              {t('webDashboard.common.ok', 'OK')}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function DeleteDialog({
  preset,
  onConfirm,
  onCancel,
}: {
  preset?: string;
  onConfirm?: () => void;
  onCancel?: () => void;
}) {
  const t = useT();
  return (
    <Dialog open={preset !== undefined} onOpenChange={(open) => (open ? undefined : onCancel?.())}>
      {preset ? (
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('webDashboard.presets.deleteTitle', 'Delete {name}?', { name: preset })}</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription className="text-base text-po-text">
              {t(
                'webDashboard.presets.deleteBody',
                'The plugins in it stay installed. Sessions that already started keep running as they are.',
              )}
            </DialogDescription>
          </DialogBody>
          <DialogFooter className="px-4 pb-4">
            <Button variant="ghost" onClick={onCancel}>
              {t('webDashboard.presets.keep', 'Keep it')}
            </Button>
            <Button variant="danger-outline" onClick={onConfirm}>
              {t('webDashboard.presets.delete', 'Delete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}
