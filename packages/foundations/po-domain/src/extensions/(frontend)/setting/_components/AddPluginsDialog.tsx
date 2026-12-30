import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  Label,
  PuzzleIcon,
} from '@agimon-ai/po-web-components';

import type { DomainPluginSummary } from '../../../../types/webDomainSettings';
import { PluginContents } from './PluginSettingsPanel';

export interface AddPluginsDialogProps {
  open: boolean;
  domain: string;
  /** Plugins not yet in `domain`. */
  candidates: readonly DomainPluginSummary[];
  selected: readonly string[];
  onOpenChange: (open: boolean) => void;
  onToggle: (plugin: string, checked: boolean) => void;
  onSubmit: () => void;
}

/**
 * Settings > Plugins > a domain > Add plugins: tick plugins you already have to load them in this
 * domain. Each shows what it brings, and a standalone one warns that it stops loading everywhere.
 */
export function AddPluginsDialog({
  open,
  domain,
  candidates,
  selected,
  onOpenChange,
  onToggle,
  onSubmit,
}: AddPluginsDialogProps) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent width="md" aria-describedby="add-plugins-description">
        <DialogHeader dismissible closeLabel={t('domain.ui.close', 'Close')}>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <DialogTitle>
              {t('domain.ui.addPluginsTo', 'Add plugins to')} <span className="font-mono">{domain}</span>
            </DialogTitle>
            <DialogDescription id="add-plugins-description">
              {t(
                'domain.ui.sessionsThatPickGetThePluginsYouTick',
                'Sessions that pick {domain} get the plugins you tick. A plugin can be in more than one domain.',
                { domain },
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
            {candidates.length > 0 ? (
              <ul className="flex flex-col gap-4">
                {candidates.map((plugin) => {
                  const id = `add-plugin-${plugin.name}`;
                  return (
                    <li key={plugin.name} className="flex items-start gap-2.5">
                      <Checkbox
                        id={id}
                        className="mt-0.5"
                        checked={selected.includes(plugin.name)}
                        onCheckedChange={(checked) => onToggle(plugin.name, checked === true)}
                      />
                      <div className="flex min-w-0 flex-col items-start gap-0.5">
                        <Label htmlFor={id} className="flex items-baseline gap-2 font-normal">
                          <span className="font-mono text-base text-po-text">{plugin.name}</span>
                          {plugin.version ? (
                            <span className="font-mono text-sm text-po-dim">{plugin.version}</span>
                          ) : null}
                        </Label>
                        {plugin.description ? <span className="text-sm text-po-dim">{plugin.description}</span> : null}
                        <PluginContents plugin={plugin} />
                        <span className="text-sm text-po-dim">
                          {plugin.domains.length > 0 ? (
                            <>
                              {t('domain.ui.alreadyIn', 'Already in')}{' '}
                              <span className="font-mono">{plugin.domains.join(', ')}</span>.
                            </>
                          ) : (
                            t(
                              'domain.ui.standaloneNowSoItLoadsInEverySession',
                              'Standalone now, so it loads in every session. Once added it loads only where a domain that has it is picked.',
                            )
                          )}
                        </span>
                      </div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <EmptyState
                size="compact"
                icon={<PuzzleIcon />}
                title={t('domain.ui.noPluginsToAdd', 'No plugins to add')}
                description={t(
                  'domain.ui.everyPluginIsAlreadyInUploadANew',
                  'Every plugin is already in {value1}. Upload a new one to add more.',
                  {
                    value1: domain,
                  },
                )}
              />
            )}
          </DialogBody>
          <DialogFooter variant="bar">
            <span className="text-sm text-po-dim">
              {t('domain.ui.changesApplyToNewSessions', 'Changes apply to new sessions.')}
            </span>
            <div className="flex shrink-0 items-center gap-2 py-1.5">
              <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                {t('domain.ui.cancel', 'Cancel')}
              </Button>
              <Button type="submit" variant="primary" size="sm" disabled={selected.length === 0}>
                {selected.length > 1
                  ? t('domain.ui.addPlugins', 'Add {value1} plugins', { value1: String(selected.length) })
                  : t('domain.ui.addPlugin', 'Add plugin')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
