import { loadDomainsAsync } from '@agimon-ai/po-config/domains';
import { type PoHeadlessCommand, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { PO_RESOURCE_CATALOG_ENTRY_TYPE, type ResourceCatalogProjection } from '../../../../../schemas/resourceCatalog';
import {
  DOMAIN_COMMAND,
  domainToggleOptions,
  toggledDomains,
  toggleOptionDomain,
} from '../../../../../services/domainText';
import type { DomainEngine } from '../../../../../services/workspaceEngine';

export function createDomainServerCommand(
  engine: DomainEngine,
  host: PoHeadlessHostService,
  fs: FileSystem,
  path: Path.Path,
  t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
    _key,
    fallback,
    vars,
  ) => formatMessage(fallback, vars),
): PoHeadlessCommand {
  return {
    name: DOMAIN_COMMAND,
    description: t('domain.command.description', 'Show or change the active Po domains.'),
    async execute(args, execution) {
      const homeDirectory = execution.configHomeDirectory ?? execution.environment.HOME;
      if (!homeDirectory) throw new Error('Domain configuration requires a home directory.');
      const readAvailable = async () =>
        engine.names(
          await loadDomainsAsync(
            fs,
            execution.repoRoot,
            BACKGROUND_CONTEXT,
            homeDirectory,
            execution.configEnvironment ?? execution.environment,
            null,
            path,
          ),
        );
      const available = await readAvailable();
      let requested = engine.splitDomains(args);
      let fullSet = false;
      if (requested.length === 0) {
        const listing = {
          active: [...execution.selection.domains],
          effective: [...execution.selection.domains],
          available: [...available],
        };
        const selected = await execution.client.request({
          kind: 'select',
          title: t('domain.command.pickerTitle', 'Domains (active: {domains})', {
            domains: listing.effective.join(', ') || t('domain.command.none', '(none)'),
          }),
          options: domainToggleOptions(listing).map((label) => ({ label, value: label })),
        });
        if (typeof selected !== 'string' || !selected) return;
        const domains = engine.domainSelectionReply(selected);
        fullSet = domains !== null;
        requested = domains ?? toggledDomains(listing.effective, toggleOptionDomain(selected));
      }
      requested = engine.normalizeDomainNames(requested);
      const unknown = requested.filter((name) => !available.includes(name));
      if (unknown.length > 0)
        throw new Error(
          t('domain.command.unknownDomain', 'Unknown domain: {domains}', { domains: unknown.join(', ') }),
        );
      if (fullSet) {
        const wanted = new Set(requested);
        const current = new Set(execution.selection.domains);
        requested = [
          ...execution.selection.domains.filter((name) => wanted.has(name)),
          ...available.filter((name) => wanted.has(name) && !current.has(name)),
        ];
      }
      if (
        !execution.session?.settingsSwitch?.hasActive?.() &&
        requested.length === execution.selection.domains.length &&
        requested.every((name, index) => name === execution.selection.domains[index])
      ) {
        return;
      }

      // The web composer caches get_commands for `$` completion. Signal only after
      // the headless host has reconciled commands so the re-read sees this selection.
      const publish = async () => {
        const projection: ResourceCatalogProjection = { version: 1, revision: Date.now() };
        await execution.session.appendCustomEntry(PO_RESOURCE_CATALOG_ENTRY_TYPE, projection);
      };
      const change = { axis: 'domains' as const, domains: requested };
      if (!execution.session.settingsSwitch) {
        await host.changeSelection(change);
        await publish();
        return;
      }
      await host.changeSelection(change, {
        afterApply: publish,
        async validate() {
          const current = await readAvailable();
          if (requested.some((name) => !current.includes(name))) throw new Error('Domain is no longer available.');
        },
      });
    },
  };
}
