import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import {
  Button,
  ChevronDownIcon,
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
  Input,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowText,
  SettingsRowTitle,
  SettingsRowDescription,
  SettingsTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useLayoutEffect, useState } from 'react';

import { VaultSecrets, VaultSecretDialog, VaultProtectionCard } from './VaultExplorerView';

const base = 'Default';
const production = 'Production';
const github = 'GitHub';
const tabs = ['Secrets', 'Settings', 'Access'];
const initial = [
  { name: github, key: 'API key', scope: base, updated: 'Yesterday' },
  { name: 'Linear', key: 'Token', scope: production, updated: 'Dec 10' },
  { name: 'OpenAI', key: 'API key', scope: production, updated: 'Dec 8' },
];
type Action =
  | 'Add secret'
  | 'Override'
  | 'Replace'
  | 'Remove'
  | 'Manage environments'
  | 'New environment'
  | 'Host preference'
  | 'Edit setting'
  | 'Reset setting'
  | 'Revoke access';
type Props = { start?: Action; section?: string; empty?: boolean; light?: boolean };
function Target({ start, section = 'Secrets', empty = false, light = false }: Props) {
  useLayoutEffect(() => {
    applyTheme(builtinTheme(light ? 'po-one-light' : 'po-nord-dark')!, document.documentElement);
  }, [light]);
  const [envs, setEnvs] = useState([base, 'Development', production]);
  const [scope, view] = useState(production);
  const [preferred, prefer] = useState('Development');
  const [tab, select] = useState(section);
  const [entries, setEntries] = useState(empty ? [] : initial);
  const [query, search] = useState('');
  const [notice, notify] = useState('');
  const [action, open] = useState<Action | undefined>(start);
  const [item, pick] = useState(initial[0]!);
  const [draft, edit] = useState('');
  const [key, changeKey] = useState('');
  const [candidate, choose] = useState(production);
  const [settings, update] = useState<Record<string, string>>({ Default: 'https://reports.example' });
  const [access, revoke] = useState(true);
  const setting = settings[scope] ?? settings[base];
  const local = entries.filter((e) => e.scope === scope);
  const inherited = entries.filter((e) => e.scope === base && !local.some((l) => l.name === e.name && l.key === e.key));
  const all = [...local, ...inherited].sort((a, b) => a.name.localeCompare(b.name));
  const matches = all.filter((e) => (e.name + ' ' + e.key).toLowerCase().includes(query.trim().toLowerCase()));
  const adding = action === 'Add secret';
  const creating = action === 'New environment';
  const managing = action === 'Manage environments';
  const writing = adding || action === 'Override' || action === 'Replace';
  const editing = action === 'Edit setting';
  const destructive = action === 'Revoke access' || action === 'Reset setting';
  const fallback =
    scope !== base && entries.some((e) => e.scope === base && e.name === item.name && e.key === item.key);
  const duplicate = creating
    ? envs.some((e) => e.toLowerCase() === draft.trim().toLowerCase())
    : adding && all.some((e) => e.name === draft.trim() && e.key === key.trim());
  const disabled =
    duplicate || ((adding || creating) && !draft.trim()) || (adding && !key.trim()) || (editing && !draft.trim());
  function show(next?: Action) {
    edit(next === 'Edit setting' ? (setting ?? '') : '');
    changeKey('');
    notify('');
    open(next);
  }
  function browse(value: string) {
    view(value);
    search('');
    show();
  }
  const title =
    action === 'Host preference'
      ? 'Use ' + candidate + ' as host preference?'
      : action === 'Override'
        ? 'Override in ' + scope
        : action === 'Remove'
          ? 'Remove from ' + scope + '?'
          : action === 'Revoke access'
            ? 'Revoke access for Reports?'
            : action === 'Reset setting'
              ? scope === base
                ? 'Clear value?'
                : 'Reset to Default?'
              : action;
  const commit =
    writing || editing
      ? 'Save in ' + scope
      : creating
        ? 'Create environment'
        : action === 'Host preference'
          ? 'Use ' + candidate
          : action === 'Reset setting'
            ? scope === base
              ? 'Clear value'
              : 'Reset to Default'
            : action;
  function save() {
    if (disabled) return;
    let message = 'Saved in ' + scope;
    if (writing) {
      setEntries([
        ...entries.filter((e) => adding || e !== item || e.scope !== scope),
        { name: adding ? draft.trim() : item.name, key: adding ? key.trim() : item.key, scope, updated: 'Just now' },
      ]);
      search('');
    }
    if (action === 'Remove') {
      setEntries(entries.filter((e) => e !== item));
      message = fallback ? 'Now using Default' : 'Removed from ' + scope;
    }
    if (creating) {
      const name = draft.trim();
      setEnvs([...envs, name]);
      browse(name);
      message = 'Created ' + name + '. Session unchanged.';
    }
    if (action === 'Host preference') {
      prefer(candidate);
      message = 'Host preference: ' + candidate + '. Pinned sessions unchanged.';
    }
    if (editing) update({ ...settings, [scope]: draft });
    if (action === 'Reset setting') {
      const next = { ...settings };
      delete next[scope];
      update(next);
      message = scope !== base && next[base] ? 'Now using Default' : 'Value cleared';
    }
    if (action === 'Revoke access') {
      revoke(false);
      message = 'Reports access revoked in Production';
    }
    show();
    notify(message);
  }
  return (
    <main className="min-h-screen w-screen bg-po-bg px-4 py-6 sm:px-10 sm:py-12">
      <div className="mx-auto flex max-w-4xl flex-col gap-5">
        <SettingsTitle>Vault &amp; environments</SettingsTitle>
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center gap-x-3">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" className="min-h-11 max-w-full">
                  <span className="truncate">Viewing: {scope}</span>
                  <ChevronDownIcon className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start">
                {envs.map((e) => (
                  <DropdownMenuItem key={e} onSelect={() => browse(e)}>
                    {e}
                    {e === preferred ? ' · Host preference' : ''}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant="ghost"
              className="min-h-11 text-po-green underline"
              onClick={() => show('Manage environments')}
            >
              Manage environments
            </Button>
          </div>
          <SettingsNote>Browsing won’t switch your session.</SettingsNote>
        </div>
        {notice && (
          <p role="status" className="text-sm text-po-green">
            {notice}
          </p>
        )}
        <Tabs
          value={tab}
          onValueChange={(v) => {
            select(v);
            notify('');
          }}
        >
          <TabsList aria-label="Vault sections" className="min-h-12 w-full sm:w-fit">
            {tabs.map((t) => (
              <TabsTrigger className="min-h-11 flex-1 whitespace-nowrap sm:min-w-28" value={t} key={t}>
                {t}
                {t === 'Secrets' ? ' (' + all.length + ')' : ''}
              </TabsTrigger>
            ))}
          </TabsList>
          <TabsContent value="Secrets" className="flex flex-col gap-4 pt-3">
            <VaultSecrets
              scope={scope}
              query={query}
              onQueryChange={search}
              onAdd={() => show('Add secret')}
              onRetry={() => show()}
              canManage
              total={all.length}
              rows={matches.map((e) => {
                function openEntry(next: Action) {
                  pick(e);
                  show(next);
                }
                return {
                  ...e,
                  id: JSON.stringify([e.name, e.key]),
                  inherited: e.scope !== scope,
                  source: e.scope !== scope ? 'From Default' : scope,
                  onReplace: () => openEntry('Replace'),
                  onRemove: () => openEntry('Remove'),
                  onOverride: () => openEntry('Override'),
                };
              })}
            />
          </TabsContent>
          <TabsContent value="Settings" className="pt-3">
            <SettingsCard>
              <SettingsRow className="flex-wrap">
                <SettingsRowText>
                  <SettingsRowTitle>Reports / API URL</SettingsRowTitle>
                  <SettingsRowDescription>
                    {setting ?? 'Not set'} · {settings[scope] ? scope : setting ? 'From Default' : 'No fallback'}
                  </SettingsRowDescription>
                </SettingsRowText>
                <Button variant="outline" onClick={() => show('Edit setting')}>
                  Edit
                </Button>
                {settings[scope] && (
                  <Button variant="ghost" onClick={() => show('Reset setting')}>
                    {scope === base ? 'Clear value' : 'Reset to Default'}
                  </Button>
                )}
              </SettingsRow>
            </SettingsCard>
          </TabsContent>
          <TabsContent value="Access" className="pt-3">
            <SettingsCard>
              <SettingsRow>
                <SettingsRowText>
                  <SettingsRowTitle>
                    {access && scope === production ? 'Reports' : 'No plugin access in ' + scope}
                  </SettingsRowTitle>
                  {access && scope === production && (
                    <SettingsRowDescription>
                      GitHub / API key · {all.find((e) => e.name === github)?.scope ?? 'Unavailable'}
                    </SettingsRowDescription>
                  )}
                </SettingsRowText>
                {access && scope === production && (
                  <Button variant="outline" onClick={() => show('Revoke access')}>
                    Revoke…
                  </Button>
                )}
              </SettingsRow>
            </SettingsCard>
          </TabsContent>
        </Tabs>
        <VaultProtectionCard
          title="Vault protection"
          description="Encrypted on this host"
          details="Saved values are never shown. Replace a secret to change it."
        />
        <SettingsNote>Interactive preview · Sample data only. Nothing is saved.</SettingsNote>
      </div>
      {writing || action === 'Remove' ? (
        <VaultSecretDialog
          kind={adding ? 'add' : action === 'Override' ? 'override' : action === 'Replace' ? 'replace' : 'remove'}
          title={title!}
          confirm={commit!}
          description={
            adding
              ? 'Add a sample key to ' + scope + '.'
              : item.name +
                ' / ' +
                item.key +
                ' · ' +
                (action === 'Remove'
                  ? fallback
                    ? 'Default will take over.'
                    : 'This value will no longer be available.'
                  : action === 'Override'
                    ? 'Default stays unchanged.'
                    : 'Only the value in ' + scope + ' will change.')
          }
          canManage
          draft={{ namespace: draft, key, value: 'sample-only' }}
          valueLabel="New secret · sample only"
          readOnly
          onDraftChange={(field, value) => {
            if (field === 'namespace') edit(value.slice(0, 45));
            if (field === 'key') changeKey(value.slice(0, 40));
          }}
          draftError={duplicate ? { field: 'form', message: 'Already exists. Choose a different name.' } : undefined}
          onSubmit={save}
          onCancel={() => show()}
        />
      ) : (
        <Dialog
          open={!!action}
          onOpenChange={(v) => {
            if (!v) show();
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{title}</DialogTitle>
            </DialogHeader>
            <DialogBody className="gap-4">
              <DialogDescription>
                {managing
                  ? 'Default supplies missing values. Pinned sessions keep their choice.'
                  : creating
                    ? 'The key stays the same if you rename this environment.'
                    : action === 'Host preference'
                      ? 'Currently ' + preferred + '. Pinned sessions keep their choice.'
                      : action === 'Revoke access'
                        ? 'Production · GitHub / API key. Requests already sent cannot be recalled.'
                        : action === 'Reset setting'
                          ? 'Reports / API URL will use ' +
                            (scope === base ? 'no value' : (settings[base] ?? 'no value')) +
                            '.'
                          : editing
                            ? 'Reports / API URL · Not a secret.'
                            : null}
              </DialogDescription>

              {managing &&
                envs.map((e) => (
                  <div key={e} className="flex flex-wrap items-center justify-between gap-2">
                    <Button variant="ghost" onClick={() => browse(e)}>
                      {e}
                      {e === scope ? ' · Viewing' : ''}
                    </Button>
                    {preferred === e ? (
                      <SettingsNote>Host preference</SettingsNote>
                    ) : (
                      <Button
                        variant="outline"
                        onClick={() => {
                          choose(e);
                          show('Host preference');
                        }}
                      >
                        Use as host preference
                      </Button>
                    )}
                  </div>
                ))}
              {(creating || editing) && (
                <label className="grid gap-2 text-sm">
                  {creating ? 'Label' : 'API URL'}
                  <Input value={draft} maxLength={45} onChange={(e) => edit(e.target.value)} />
                </label>
              )}
              {creating && <SettingsNote>Key: {draft.trim().toLowerCase().replaceAll(' ', '-')}</SettingsNote>}
              {duplicate && <p role="alert">Already exists. Choose a different name.</p>}
              <DialogFooter>
                <Button variant="ghost" onClick={() => show()}>
                  Cancel
                </Button>
                {managing ? (
                  <Button variant="primary" onClick={() => show('New environment')}>
                    New environment
                  </Button>
                ) : (
                  <Button disabled={disabled} variant={destructive ? 'danger-outline' : 'primary'} onClick={save}>
                    {commit}
                  </Button>
                )}
              </DialogFooter>
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}
    </main>
  );
}
const meta = { title: 'Vault/Explorer', component: Target, tags: ['style-system', 'web'] };
export default meta;
export const Playground = { render: () => <Target /> };
export const Override = { render: () => <Target start="Override" /> };
export const Environments = { render: () => <Target start="Manage environments" /> };
export const Settings = { render: () => <Target section="Settings" /> };
export const Access = { render: () => <Target section="Access" /> };
export const Empty = { render: () => <Target empty /> };
export const Light = { render: () => <Target light /> };
