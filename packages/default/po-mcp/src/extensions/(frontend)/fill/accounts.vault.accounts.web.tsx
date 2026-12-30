import { defineFill, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowText,
  SettingsRowTitle,
  SettingsRowDescription,
} from '@agimon-ai/po-web-components';

import { type Accounts, isAccounts, useVaultAccounts } from './_components/useVaultAccounts';
function Rows(props: Accounts) {
  const { note, rows, busy } = useVaultAccounts(props, useT());
  if (note) return <SettingsNote>{note}</SettingsNote>;
  if (!rows?.length) return null;
  return (
    <SettingsCard>
      {rows.map((row) => (
        <SettingsRow key={row.server.name} className="flex-wrap">
          <SettingsRowText className="basis-48 break-words">
            <SettingsRowTitle>{row.title}</SettingsRowTitle>
            <SettingsRowDescription>{row.detail}</SettingsRowDescription>
            {row.impact && <SettingsRowDescription>{row.impact}</SettingsRowDescription>}
          </SettingsRowText>
          {row.actions.map((action) =>
            'url' in action ? (
              <Button asChild key={action.label}>
                <a href={action.url} target="_blank" rel="noopener noreferrer">
                  {action.label}
                </a>
              </Button>
            ) : (
              <Button key={action.label} disabled={busy} variant="outline" onClick={action.run}>
                {action.label}
              </Button>
            ),
          )}
        </SettingsRow>
      ))}
    </SettingsCard>
  );
}
export default defineFill({
  slot: 'vault.accounts',
  id: 'accounts',
  component: (props: unknown) =>
    isAccounts(props) ? <Rows key={JSON.stringify([props.workspace.id, props.environmentId])} {...props} /> : null,
});
