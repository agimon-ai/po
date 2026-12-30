import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import {
  Button,
  Input,
  SettingsCard,
  SettingsRow,
  SettingsRowText,
  SettingsRowTitle,
  SettingsRowDescription,
  SettingsTitle,
  SettingsNote,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useLayoutEffect } from 'react';

import { environments, type Step, useJourney } from './vaultJourney.fixture';
function Target({ initial, light = false }: { initial: Step; light?: boolean }) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(light ? 'po-one-light' : 'po-nord-dark')!, document.documentElement);
  }, [light]);
  const { screen, step, browsing, environment, setEnvironment, value, setValue, navigate, rows, disabled, search } =
    useJourney(initial);
  return (
    <main className="min-h-screen w-screen bg-po-bg p-4 text-po-hi sm:p-6">
      <div className="mx-auto flex max-w-2xl flex-col gap-4" key={step}>
        <SettingsNote>{screen.scope}</SettingsNote>
        <SettingsTitle>{screen.title}</SettingsTitle>
        {browsing && (
          <Tabs value={environment} onValueChange={setEnvironment}>
            <TabsList aria-label="Browse environment" className="h-auto flex-wrap">
              {environments.map((name) => (
                <TabsTrigger key={name} value={name}>
                  {name}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}
        {screen.field && (
          <label className="flex flex-col gap-2 text-sm">
            {screen.field}
            <Input
              type={step === 'Override' ? 'password' : 'text'}
              autoComplete="off"
              value={value}
              onChange={(event) => setValue(event.currentTarget.value)}
            />
          </label>
        )}
        {rows.length > 0 && (
          <SettingsCard>
            {rows.map(([name, detail, action]) => (
              <SettingsRow key={name + detail} className="flex-wrap">
                <SettingsRowText className="basis-48">
                  <SettingsRowTitle>{name}</SettingsRowTitle>
                  <SettingsRowDescription>{detail}</SettingsRowDescription>
                </SettingsRowText>
                {action && (
                  <Button variant={action[2] ?? 'outline'} onClick={() => navigate(action[1], name)}>
                    {action[0]}
                  </Button>
                )}
              </SettingsRow>
            ))}
          </SettingsCard>
        )}
        {search && !rows.length && <SettingsNote>No matches. Try a different search.</SettingsNote>}
        {screen.note && <SettingsNote>{screen.note}</SettingsNote>}
        <div className="flex flex-wrap gap-3">
          {screen.actions?.map(([label, next, variant]) => (
            <Button
              key={label}
              variant={variant ?? 'outline'}
              disabled={disabled && variant === 'primary'}
              onClick={() => navigate(next)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
    </main>
  );
}
const meta = { title: 'Vault/Environment journey', component: Target, tags: ['style-system', 'mockup', 'web'] };
export default meta;
export const Playground = { render: () => <Target initial="Vault" /> };
export const Light = { render: () => <Target initial="Vault" light /> };
export const Directory = { render: () => <Target initial="Directory" /> };
export const Catalog = { render: () => <Target initial="Catalog" /> };
export const Create = { render: () => <Target initial="Create" /> };
export const Region = { render: () => <Target initial="Region" /> };
export const Override = { render: () => <Target initial="Override" /> };
export const Offline = { render: () => <Target initial="Offline" /> };
export const Conflict = { render: () => <Target initial="Conflict" /> };
export const Grant = { render: () => <Target initial="Grant" /> };
export const ActiveGrant = { render: () => <Target initial="ActiveGrant" /> };
export const Attention = { render: () => <Target initial="Attention" /> };
export const Resolved = { render: () => <Target initial="Resolved" /> };
export const Admin = { render: () => <Target initial="Admin" /> };
export const Menu = { render: () => <Target initial="Menu" /> };
export const Switch = { render: () => <Target initial="Switch" /> };
export const Checking = { render: () => <Target initial="Checking" /> };
export const Busy = { render: () => <Target initial="Busy" /> };
export const Workspace = { render: () => <Target initial="Workspace" /> };
export const Credentials = { render: () => <Target initial="Credentials" /> };
export const Accounts = { render: () => <Target initial="Accounts" /> };
export const Unverified = { render: () => <Target initial="Unverified" /> };
export const Login = { render: () => <Target initial="Login" /> };
export const Refresh = { render: () => <Target initial="Refresh" /> };
export const Run = { render: () => <Target initial="Run" /> };
export const Removal = { render: () => <Target initial="Removal" /> };
export const Scheduled = { render: () => <Target initial="Scheduled" /> };
