import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  Label,
  Panel,
  Textarea,
} from '@agimon-ai/po-web-components';
import { type CSSProperties, type ReactNode, useId, useState } from 'react';

import { cloudTranslator, type CloudLocale } from './cloudProfiles.locales';
import { cloudProfiles, cloudRuns } from './profileView.fixtures';

const meta = { title: 'Web/Profile/CloudProfiles', tags: ['style-system', 'mockup'] };
export default meta;

type Screen = 'list' | 'create' | 'edit' | 'delete' | 'refused' | 'defaults' | 'checkIns' | 'revoked' | 'failed';
type Scope = 'member' | 'org';

/** Capture contract: narrow previews use Nord dark, wide previews use One light. No host store is changed. */
function Frame({ children }: { children: ReactNode }) {
  const dark = typeof window !== 'undefined' && window.matchMedia('(max-width: 639px)').matches;
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      className="min-h-screen w-screen bg-po-bg px-4 py-6 text-base text-po-text"
      style={
        theme ? ({ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties) : undefined
      }
    >
      <main className="mx-auto flex max-w-4xl flex-col gap-5">{children}</main>
    </div>
  );
}

/** Pure local presentation state. Buttons never pretend a server mutation succeeded. */
function CloudStory({
  initial = 'list',
  admin = false,
  locale = 'en',
}: {
  initial?: Screen;
  admin?: boolean;
  locale?: CloudLocale;
}) {
  const t = cloudTranslator(locale);
  const id = useId();
  const [screen, setScreen] = useState<Screen>(initial);
  const [scope, setScope] = useState<Scope>('member');
  const [name, setName] = useState('Rhea');
  const [persona, setPersona] = useState(t('personaValue'));
  const [memberDefault, setMemberDefault] = useState<Scope>('member');
  const [notice, setNotice] = useState(false);
  const preview = () => setNotice(true);
  const open = (next: Screen, nextScope: Scope = 'member') => {
    setScope(nextScope);
    setNotice(false);
    setScreen(next);
  };
  const scopeLabel = (value: Scope) => (value === 'member' ? t('private') : t('org'));
  const footer = (label: string) => (
    <div className="flex flex-wrap justify-end gap-2 border-t border-po-border-soft pt-4">
      <Button variant="outline" onClick={() => open('list')}>
        {t('cancel')}
      </Button>
      <Button variant="primary" onClick={preview}>
        {label}
      </Button>
    </div>
  );
  return (
    <Frame>
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold text-po-hi">{t('profiles')}</h1>
        {screen === 'list' ? (
          <Button variant="primary" onClick={() => open('create')}>
            {t('create')}
          </Button>
        ) : null}
      </header>
      {notice ? (
        <p role="status" className="text-sm text-po-dim">
          {t('preview')}
        </p>
      ) : null}
      {screen === 'list' ? (
        <>
          <p className="text-sm text-po-dim">{admin ? t('adminNotice') : t('memberNotice')}</p>
          {(['member', 'org'] as const).map((group) => (
            <section key={group} className="flex flex-col gap-3" aria-labelledby={`${id}-${group}`}>
              <h2 id={`${id}-${group}`} className="text-lg font-semibold text-po-hi">
                {group === 'member' ? t('privateGroup') : t('orgGroup')}
              </h2>
              {cloudProfiles
                .filter((profile) => profile.scope === group)
                .map((profile) => (
                  <Panel
                    key={`${profile.scope}:${profile.id}`}
                    className="flex min-w-0 items-start justify-between gap-3 p-4"
                  >
                    <div className="flex min-w-0 flex-col gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-base font-semibold text-po-hi">{profile.displayName}</h3>
                        <Badge tone={group === 'member' ? 'magenta' : 'blue'}>{scopeLabel(group)}</Badge>
                        <Badge>{group === 'member' ? t('memberDefault') : t('orgDefault')}</Badge>
                      </div>
                      <p className="text-sm text-po-dim">{t(profile.roleKey)}</p>
                    </div>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          aria-label={`${t('actions')}: ${profile.displayName} · ${scopeLabel(group)}`}
                        >
                          ···
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent>
                        <DropdownMenuItem onSelect={() => open('defaults', group)}>{t('defaults')}</DropdownMenuItem>
                        {group === 'member' || admin ? (
                          <>
                            <DropdownMenuItem onSelect={() => open('edit', group)}>{t('edit')}</DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => open('checkIns', group)}>
                              {t('checkIns')}
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem variant="destructive" onSelect={() => open('delete', group)}>
                              {t('delete')}
                            </DropdownMenuItem>
                          </>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </Panel>
                ))}
            </section>
          ))}
        </>
      ) : null}
      {screen === 'failed' ? (
        <EmptyState
          size="page"
          tone="error"
          title={t('failed')}
          description={t('failedHelp')}
          action={{ label: t('retry'), onAction: preview }}
        />
      ) : null}
      {screen === 'create' || screen === 'edit' ? (
        <Panel className="mx-auto flex w-full max-w-xl flex-col gap-5 p-5">
          <h2 className="text-xl font-semibold text-po-hi">{screen === 'create' ? t('create') : t('edit')}</h2>
          {screen === 'create' ? (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 font-medium text-po-hi">{t('scope')}</legend>
              {(['member', ...(admin ? ['org' as const] : [])] as const).map((value) => (
                <label key={value} className="flex items-center gap-2 text-po-text">
                  <input
                    type="radio"
                    name={`${id}-scope`}
                    value={value}
                    checked={scope === value}
                    onChange={() => setScope(value)}
                  />
                  {scopeLabel(value)}
                </label>
              ))}
              <p className="text-sm text-po-dim">{t('scopeHelp')}</p>
            </fieldset>
          ) : (
            <>
              <Badge className="self-start">{scopeLabel(scope)}</Badge>
              <p className="text-sm text-po-dim">{t('editHelp')}</p>
            </>
          )}
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-name`}>{t('name')}</Label>
            <Input id={`${id}-name`} value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor={`${id}-persona`}>{t('persona')}</Label>
            <Textarea
              id={`${id}-persona`}
              rows={4}
              value={persona}
              onChange={(event) => setPersona(event.target.value)}
            />
          </div>
          {footer(screen === 'create' ? t('create') : t('save'))}
        </Panel>
      ) : null}
      {screen === 'delete' || screen === 'refused' ? (
        <Panel className="mx-auto flex w-full max-w-xl flex-col gap-4 p-5">
          <h2 className="text-xl font-semibold text-po-hi">
            {screen === 'refused' ? t('refused') : t('confirmDelete')}
          </h2>
          <Badge className="self-start">{scopeLabel(scope)}</Badge>
          <p className="text-base text-po-dim">{screen === 'refused' ? t('refusal') : t('deleteHelp')}</p>
          {screen === 'refused' ? (
            <Button className="self-end" variant="outline" onClick={() => open('list')}>
              {t('close')}
            </Button>
          ) : (
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" onClick={() => open('list')}>
                {t('cancel')}
              </Button>
              <Button variant="danger" onClick={() => open('refused', scope)}>
                {t('delete')}
              </Button>
            </div>
          )}
        </Panel>
      ) : null}
      {screen === 'defaults' ? (
        <Panel className="mx-auto flex w-full max-w-xl flex-col gap-5 p-5">
          <h2 className="text-xl font-semibold text-po-hi">{t('defaults')}</h2>
          <p className="text-sm text-po-dim">{t('defaultHelp')}</p>
          <fieldset className="flex flex-col gap-3">
            <legend className="mb-3 font-semibold text-po-hi">{t('memberDefault')}</legend>
            {(['member', 'org'] as const).map((value) => (
              <label key={value} className="flex items-center gap-2">
                <input
                  type="radio"
                  name={`${id}-default`}
                  checked={memberDefault === value}
                  onChange={() => setMemberDefault(value)}
                />
                {value === 'member' ? t('defaultPrivate') : t('defaultOrg')}
              </label>
            ))}
          </fieldset>
          {admin ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor={`${id}-org-default`}>{t('orgDefault')}</Label>
              <label className="flex items-center gap-2">
                <input id={`${id}-org-default`} type="radio" name={`${id}-org-choice`} defaultChecked />
                {t('defaultOrg')}
              </label>
            </div>
          ) : null}
          {footer(t('save'))}
        </Panel>
      ) : null}
      {screen === 'checkIns' || screen === 'revoked' ? (
        <>
          <Panel className="flex flex-col gap-4 p-5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold text-po-hi">{t('checkIns')}</h2>
              <Badge>{scopeLabel(scope)}</Badge>
            </div>
            {screen === 'revoked' ? (
              <p role="status" className="font-semibold text-po-hi">
                {t('revoked')}
              </p>
            ) : null}
            <p className="text-base text-po-dim">{t('runsAs')}</p>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-schedule`}>{t('schedule')}</Label>
                <Input id={`${id}-schedule`} defaultValue={t('daily')} disabled={screen === 'revoked'} />
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor={`${id}-timezone`}>{t('timezone')}</Label>
                <Input id={`${id}-timezone`} defaultValue="Asia/Ho_Chi_Minh" disabled={screen === 'revoked'} />
              </div>
            </div>
            <p className="text-sm text-po-dim">{screen === 'revoked' ? t('revokedHelp') : t('accessHelp')}</p>
            {screen === 'checkIns' ? footer(t('enable')) : null}
          </Panel>
          <Panel className="flex flex-col gap-4 p-5">
            <h2 className="text-lg font-semibold text-po-hi">{t('status')}</h2>
            <p className="text-sm text-po-dim">{t('historyHelp')}</p>
            <ul className="divide-y divide-po-border-soft">
              {cloudRuns.map((run) => (
                <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 py-3">
                  <div className="flex flex-col gap-1">
                    <time dateTime={run.at} className="text-sm text-po-dim">
                      {new Intl.DateTimeFormat(locale, {
                        dateStyle: 'medium',
                        timeStyle: 'short',
                        timeZone: 'UTC',
                      }).format(new Date(run.at))}
                    </time>
                    <span className="font-mono text-sm text-po-dim">{run.id}</span>
                  </div>
                  <Badge tone="green">{t(run.outcome)}</Badge>
                </li>
              ))}
            </ul>
          </Panel>
        </>
      ) : null}
    </Frame>
  );
}

export const Playground = { render: () => <CloudStory /> };
export const AdminList = { render: () => <CloudStory admin /> };
export const CreateMember = { render: () => <CloudStory initial="create" /> };
export const CreateAdmin = { render: () => <CloudStory initial="create" admin /> };
export const Edit = { render: () => <CloudStory initial="edit" /> };
export const DeleteConfirmation = { render: () => <CloudStory initial="delete" /> };
export const DeleteRefused = { render: () => <CloudStory initial="refused" /> };
export const MemberDefault = { render: () => <CloudStory initial="defaults" /> };
export const OrgDefault = { render: () => <CloudStory initial="defaults" admin /> };
export const CheckIns = { render: () => <CloudStory initial="checkIns" /> };
export const AccessRevoked = { render: () => <CloudStory initial="revoked" /> };
export const LoadFailed = { render: () => <CloudStory initial="failed" /> };
export const VietnameseList = { render: () => <CloudStory locale="vi" /> };
export const ChineseList = { render: () => <CloudStory locale="zh" /> };
