import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Input,
  SettingsActions,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowText,
  SettingsRowTitle,
  SettingsRowDescription,
  SettingsSection,
  SettingsTitle,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';

import { EnvironmentExplorer } from './EnvironmentExplorer';
import { environmentRows } from './environmentRows';
import type { EnvironmentViewProps } from './useEnvironmentSettings';
export type { EnvironmentViewProps } from './useEnvironmentSettings';
export function EnvironmentView({ model: m }: EnvironmentViewProps) {
  const t = useT();
  const a = m.admin;
  if (a?.explorer) return <EnvironmentExplorer model={m} admin={a} explorer={a.explorer} t={t} />;
  const rows = environmentRows(m, t);
  const search = t('environment.settings.search', 'Find a secret or setting');
  const profiles = m.state.status === 'ready' ? m.state.settings.profiles : [];
  return (
    <SettingsSection>
      {a?.page === 'browse' && !a.inDetail && profiles.length > 0 && (
        <Tabs value={a.id} onValueChange={(id) => a.onSelectEnvironment(id, profiles.find((p) => p.id === id)?.label)}>
          <TabsList aria-label={t('environment.settings.tabs', 'Browse environment')} className="h-auto flex-wrap">
            {profiles.map((p) => (
              <TabsTrigger disabled={!!m.busy} key={p.id} value={p.id}>
                {p.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      )}
      {a && !a.inDetail && (
        <Input
          type="search"
          aria-label={search}
          placeholder={search}
          value={a.query}
          onChange={(event) => a.onQueryChange(event.target.value)}
        />
      )}
      {m.notice && <SettingsNote role={m.notice.tone === 'error' ? 'alert' : 'status'}>{m.notice.text}</SettingsNote>}
      {rows.length > 0 && (
        <SettingsCard>
          {rows.map((row, index) => (
            <SettingsRow
              key={row.id ?? row.title}
              className={
                row.input || a?.editing
                  ? 'flex-col items-stretch gap-3'
                  : 'flex-col items-stretch sm:flex-row sm:items-center'
              }
            >
              {row.title && (
                <SettingsRowText>
                  {a?.inDetail && index === 0 ? (
                    <SettingsTitle>{row.title}</SettingsTitle>
                  ) : (
                    <SettingsRowTitle>{row.title}</SettingsRowTitle>
                  )}
                  {row.detail && <SettingsRowDescription>{row.detail}</SettingsRowDescription>}
                  {row.input && (
                    <Input
                      aria-label={row.title}
                      disabled={!!m.busy}
                      value={row.input.value}
                      onChange={(event) => row.input?.change(event.target.value)}
                    />
                  )}
                </SettingsRowText>
              )}
              {row.actions && (
                <SettingsActions className="flex-wrap">
                  {row.actions.map((action) => (
                    <Button
                      key={action.label}
                      variant={action.variant ?? 'outline'}
                      size="sm"
                      disabled={!!m.busy || action.disabled}
                      onClick={() => action.run()}
                    >
                      {action.label}
                    </Button>
                  ))}
                </SettingsActions>
              )}
            </SettingsRow>
          ))}
        </SettingsCard>
      )}
      {a && !a.inDetail && profiles.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SettingsNote>{t('environment.settings.browse', 'Browsing does not switch a session.')}</SettingsNote>
          <Button size="sm" variant="outline" disabled={!!m.busy} onClick={() => a.setPage('catalog')}>
            {t('environment.settings.manage', 'Manage environments')}
          </Button>
        </div>
      )}
    </SettingsSection>
  );
}
