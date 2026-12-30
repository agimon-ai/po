import { useT } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import {
  Button,
  EmptyState,
  ServerIcon,
  SettingsActions,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { McpConfiguredServer, McpHostCapabilities } from '../../../../types/webMcp';
import { McpAddServerButton } from '../../../workspaces/(frontend)/repository-settings-panel/_components/McpAddServerButton';
import { McpSavedServerMenu } from '../../../workspaces/(frontend)/repository-settings-panel/_components/McpSavedServerMenu';
import { readHostMcpServers } from '../../../workspaces/(frontend)/repository-settings-panel/_lib/mcpSettingsApi';
import { McpApprovalSettings } from './McpApprovalSettings';

type Listing =
  | { status: 'loading'; servers?: McpConfiguredServer[] }
  | { status: 'ready'; servers: McpConfiguredServer[] }
  | { status: 'error'; error: string; servers?: McpConfiguredServer[] };

export interface McpHostServersSectionProps extends SettingsPanelProps {
  capabilities?: McpHostCapabilities;
}

/**
 * The person's own MCP servers, loaded into every repository. Sign-in and tools live on each
 * repository's page, because a server connects inside a repository's sessions, not here.
 */
export function McpHostServersSection({ request, requestWithStepUp, capabilities }: McpHostServersSectionProps) {
  const t = useT();
  const sectionRef = useRef<HTMLElement>(null);
  const loadSeqRef = useRef(0);
  const [mutationNotice, setMutationNotice] = useState<string>();
  const [listing, setListing] = useState<Listing>({ status: 'loading' });

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const result = await readHostMcpServers(request);
    if (seq !== loadSeqRef.current) return;
    setListing((current) =>
      'error' in result
        ? { status: 'error', error: result.error, ...(current.servers ? { servers: current.servers } : {}) }
        : { status: 'ready', servers: result.value.servers },
    );
  }, [request]);

  useEffect(() => {
    // Reading the person's config is the external sync; the state it sets arrives after the request.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
  }, [load]);

  const servers = listing.servers ?? [];
  // With no servers the empty card carries "Add server", so the header drops its copy.
  const empty = listing.status === 'ready' && servers.length === 0;
  const allowLocalCommands = capabilities?.localCommands ?? true;
  const addDisabled = listing.status === 'loading' || (listing.status === 'error' && listing.servers === undefined);

  return (
    <SettingsSection ref={sectionRef} tabIndex={-1} data-testid="mcp-host-settings">
      <SettingsSectionHeader>
        <div className="flex flex-col gap-0.5">
          <SettingsSectionTitle>
            {t('mcp.ui.externalServersTitle', 'External MCP servers Po uses')}
          </SettingsSectionTitle>
          <p className="text-xs text-po-dim">
            {t('mcp.ui.hostServersSubtitle', 'Defaults inherited by workspaces and sessions on this host.')}
          </p>
        </div>
        {empty ? null : (
          <SettingsActions>
            <McpAddServerButton
              request={request}
              scope="host"
              existingNames={servers.map((server) => server.name)}
              requestWithStepUp={requestWithStepUp}
              disabled={addDisabled}
              allowLocalCommands={allowLocalCommands}
              onAdded={() => void load()}
            />
          </SettingsActions>
        )}
      </SettingsSectionHeader>
      {mutationNotice ? <output className="text-sm text-po-dim">{mutationNotice}</output> : null}
      {listing.status === 'error' && listing.servers !== undefined ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 rounded-md border border-po-border-soft px-3 py-2 text-sm"
        >
          <span className="text-po-red">
            {t(
              'mcp.ui.refreshFailedShowingLastKnown',
              "Po couldn't refresh your servers just now. Showing the last known list.",
            )}{' '}
            {listing.error}
          </span>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            {t('mcp.ui.tryAgain', 'Try again')}
          </Button>
        </div>
      ) : null}
      <SettingsCard asChild>
        <ul>
          {listing.status === 'error' && listing.servers === undefined ? (
            <SettingsRow asChild role="alert">
              <li>
                <SettingsRowText>
                  <SettingsRowTitle>
                    {t('mcp.ui.poCouldntReadYourServersJustNow', "Po couldn't read your servers just now")}
                  </SettingsRowTitle>
                  <SettingsRowDescription>{listing.error}</SettingsRowDescription>
                </SettingsRowText>
                <Button variant="outline" size="sm" onClick={() => void load()}>
                  {t('mcp.ui.tryAgain', 'Try again')}
                </Button>
              </li>
            </SettingsRow>
          ) : empty ? (
            <McpAddServerButton
              request={request}
              scope="host"
              existingNames={[]}
              requestWithStepUp={requestWithStepUp}
              allowLocalCommands={allowLocalCommands}
              onAdded={() => void load()}
              // Radix hands focus back to the empty card's button when the dialog closes.
              onCloseAutoFocus={() => undefined}
              renderTrigger={(onOpen) => (
                <EmptyState
                  as="li"
                  size="compact"
                  surface="plain"
                  icon={<ServerIcon />}
                  title={t('mcp.ui.noServersYet', 'No servers yet')}
                  description={t(
                    'mcp.ui.serversYouAddHereAreAvailableInEveryRepository',
                    'Servers you add here are available in every repository.',
                  )}
                  action={{ label: t('mcp.ui.addServer', 'Add server'), onAction: onOpen, testId: 'mcp-add-server' }}
                />
              )}
            />
          ) : listing.status === 'loading' ? (
            <SettingsRow asChild>
              <li>
                <SettingsRowText>
                  <SettingsRowTitle>{t('mcp.ui.readingYourServers', 'Reading your servers')}</SettingsRowTitle>
                  <SettingsRowDescription>
                    {t('mcp.ui.thisTakesAMoment', 'This takes a moment.')}
                  </SettingsRowDescription>
                </SettingsRowText>
              </li>
            </SettingsRow>
          ) : (
            servers.map((server) => (
              <SettingsRow asChild key={server.name}>
                <li data-testid={`mcp-host-server-${server.name}`}>
                  <SettingsRowText>
                    <SettingsRowTitle className="font-mono first-letter:normal-case">{server.name}</SettingsRowTitle>
                    <SettingsRowDescription className="truncate">
                      {server.kind === 'remote'
                        ? t('mcp.ui.remote', 'Remote')
                        : t('mcp.ui.localCommand', 'Local command')}{' '}
                      · {server.target}
                    </SettingsRowDescription>
                  </SettingsRowText>
                  <McpSavedServerMenu
                    name={server.name}
                    management={server.management}
                    requestWithStepUp={requestWithStepUp}
                    liveRemoval={capabilities?.liveRemoval}
                    onChanged={(message, removed) => {
                      setMutationNotice(message);
                      void load().then(() => {
                        if (removed) sectionRef.current?.focus();
                      });
                    }}
                  />
                </li>
              </SettingsRow>
            ))
          )}
        </ul>
      </SettingsCard>
    </SettingsSection>
  );
}

/** Settings > MCP servers: the Po-wide approval preference, then the person's own servers. */
export function McpHostSettingsPanel(props: SettingsPanelProps) {
  const [capabilities, setCapabilities] = useState<McpHostCapabilities | undefined>();
  return (
    <div className="flex flex-col gap-8">
      <McpApprovalSettings {...props} onCapabilities={setCapabilities} />
      <McpHostServersSection {...props} capabilities={capabilities} />
    </div>
  );
}
