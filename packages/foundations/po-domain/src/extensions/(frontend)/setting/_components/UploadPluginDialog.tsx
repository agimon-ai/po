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
  FileIcon,
  Spinner,
} from '@agimon-ai/po-web-components';

import type { DomainPluginSummary, DomainSummary } from '../../../../types/webDomainSettings';
import { DomainPicker } from './DomainPicker';

/** Where the upload is: nothing chosen, reading the archive, showing what it holds, or refused. */
export type UploadPluginStep =
  | { kind: 'choose' }
  | { kind: 'reading'; fileName: string }
  | {
      kind: 'preview';
      fileName: string;
      plugin: DomainPluginSummary;
      selected: readonly string[];
      newDomain: string;
      newDomainError?: string;
      /** Where Po keeps the unpacked plugin, shown so nothing lands somewhere unexplained. */
      destination: string;
      /** Po is installing it; the add button waits. */
      submitting?: boolean;
    }
  | { kind: 'invalid'; fileName: string; reason: string };

export interface UploadPluginDialogProps {
  open: boolean;
  step: UploadPluginStep;
  domains: readonly DomainSummary[];
  onOpenChange: (open: boolean) => void;
  onFile: (file: File) => void;
  onToggleDomain: (domain: string, checked: boolean) => void;
  onNewDomainChange: (value: string) => void;
  onChooseAgain: () => void;
  onSubmit: () => void;
}

const ACCEPT = '.zip,application/zip';

function plural(count: number, word: 'plugin' | 'hook', t: ReturnType<typeof useT>): string {
  if (word === 'plugin')
    return count === 1
      ? t('domain.ui.plugin', '{count} plugin', { count })
      : t('domain.ui.plugins', '{count} plugins', { count });
  return count === 1
    ? t('domain.ui.hook', '{count} hook', { count })
    : t('domain.ui.hooks', '{count} hooks', { count });
}

function DropZone({ onFile }: { onFile: (file: File) => void }) {
  const t = useT();
  return (
    <label
      htmlFor="upload-plugin-file"
      className="flex cursor-pointer flex-col items-center gap-2 rounded-lg border border-dashed border-po-border bg-po-deep px-6 py-8 text-center hover:border-po-green/50 focus-within:border-po-green"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        const file = event.dataTransfer.files[0];
        if (file) onFile(file);
      }}
    >
      <FileIcon aria-hidden className="size-6 text-po-dim" />
      <span className="text-base font-semibold text-po-hi">
        {t('domain.ui.dropAZipHereOrChooseAFile', 'Drop a .zip here, or choose a file')}
      </span>
      <span className="max-w-md text-sm text-po-dim">
        {t(
          'domain.ui.aCodexOrClaudeCodePluginFolderZipped',
          'A Codex or Claude Code plugin folder, zipped. Po keeps its skills and MCP servers.',
        )}
      </span>
      <input
        id="upload-plugin-file"
        type="file"
        accept={ACCEPT}
        className="sr-only"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) onFile(file);
        }}
      />
    </label>
  );
}

function NameList({ title, names, empty }: { title: string; names: readonly string[]; empty: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-sm font-semibold text-po-hi">
        {title} <span className="font-normal text-po-dim tabular-nums">{names.length}</span>
      </span>
      {names.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {names.map((name) => (
            <li key={name} className="truncate font-mono text-sm text-po-text">
              {name}
            </li>
          ))}
        </ul>
      ) : (
        <span className="text-sm text-po-dim">{empty}</span>
      )}
    </div>
  );
}

/** What the archive holds, read before anything is saved, so adding it is an informed choice. */
function PluginPreview({ plugin }: { plugin: DomainPluginSummary }) {
  const t = useT();
  return (
    <section
      aria-label={t('domain.ui.pluginContents', 'Plugin contents')}
      className="flex flex-col gap-3 rounded-lg border border-po-border p-3"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-baseline gap-2">
          <span className="font-mono text-base font-semibold text-po-hi">{plugin.name}</span>
          {plugin.version ? <span className="font-mono text-sm text-po-dim">{plugin.version}</span> : null}
        </span>
        {plugin.description ? <span className="text-sm text-po-dim">{plugin.description}</span> : null}
      </div>
      <div className="grid grid-cols-2 gap-4">
        <NameList
          title={t('domain.ui.skills_e0921', 'Skills')}
          names={plugin.skills}
          empty={t('domain.ui.none', 'None')}
        />
        <NameList
          title={t('domain.ui.mcpServers_8d9a3', 'MCP servers')}
          names={plugin.mcpServers}
          empty={t('domain.ui.none', 'None')}
        />
      </div>
      {plugin.hooks > 0 ? (
        <p className="text-sm text-po-dim">
          {t(
            'domain.ui.itAlsoDeclaresPoDoesNotRunHooks',
            'It also declares {hooks}. Po does not run hooks, so they stay unused.',
            { hooks: plural(plugin.hooks, 'hook', t) },
          )}
        </p>
      ) : null}
    </section>
  );
}

/**
 * Settings > Plugins > Upload plugin: pick a zipped plugin, see what it brings, then choose the
 * domains that admit it. Nothing is saved until the person confirms.
 */
export function UploadPluginDialog({
  open,
  step,
  domains,
  onOpenChange,
  onFile,
  onToggleDomain,
  onNewDomainChange,
  onChooseAgain,
  onSubmit,
}: UploadPluginDialogProps) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent width="lg" aria-describedby="upload-plugin-description">
        <DialogHeader dismissible closeLabel={t('domain.ui.closeUpload', 'Close upload')}>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <DialogTitle>{t('domain.ui.uploadAPlugin', 'Upload a plugin')}</DialogTitle>
            <DialogDescription id="upload-plugin-description">
              {t(
                'domain.ui.poReadsItFirstSoYouCanSee',
                'Po reads it first, so you can see what it brings before adding it.',
              )}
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
            {step.kind === 'choose' ? <DropZone onFile={onFile} /> : null}
            {step.kind === 'reading' ? (
              <div className="flex items-center gap-2 rounded-lg border border-po-border px-3 py-6 text-sm text-po-dim">
                <Spinner className="size-4" />
                <span>
                  {t('domain.ui.reading', 'Reading')} <span className="font-mono text-po-text">{step.fileName}</span>
                </span>
              </div>
            ) : null}
            {step.kind === 'invalid' ? (
              <div role="alert" className="flex flex-col gap-1 rounded-lg border border-po-edge-red bg-po-tint-red p-3">
                <span className="text-base font-semibold text-po-red">
                  {t('domain.ui.poCanTAdd', "Po can't add")} <span className="font-mono">{step.fileName}</span>
                </span>
                <span className="text-sm text-po-text">{step.reason}</span>
              </div>
            ) : null}
            {step.kind === 'preview' ? (
              <>
                <PluginPreview plugin={step.plugin} />
                <DomainPicker
                  domains={domains}
                  selected={step.selected}
                  newDomain={step.newDomain}
                  newDomainError={step.newDomainError}
                  onToggle={onToggleDomain}
                  onNewDomainChange={onNewDomainChange}
                />
              </>
            ) : null}
          </DialogBody>
          <DialogFooter variant="bar">
            <span className="min-w-0 truncate text-sm text-po-dim">
              {step.kind === 'preview' ? (
                <>
                  {t('domain.ui.savedTo', 'Saved to')} <span className="font-mono">{step.destination}</span>
                </>
              ) : (
                t('domain.ui.nothingIsSavedUntilYouAddIt', 'Nothing is saved until you add it.')
              )}
            </span>
            <div className="flex shrink-0 items-center gap-2 py-1.5">
              <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                {t('domain.ui.cancel', 'Cancel')}
              </Button>
              {step.kind === 'invalid' ? (
                <Button type="button" variant="outline" size="sm" onClick={onChooseAgain}>
                  {t('domain.ui.chooseAnotherFile', 'Choose another file')}
                </Button>
              ) : (
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={step.kind !== 'preview'}
                  loading={step.kind === 'preview' && step.submitting === true}
                  loadingLabel={t('domain.ui.addingThePlugin', 'Adding the plugin')}
                >
                  {t('domain.ui.addPlugin', 'Add plugin')}
                </Button>
              )}
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
