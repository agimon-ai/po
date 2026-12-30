import { useLocale } from '@agimon-ai/po-core/web';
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
  LoadingState,
  Panel,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useEffect, useId, useRef, useState } from 'react';

import type {
  ManagementCatalog,
  ManagementProfileDetail,
  ManagementProfileSummary,
  ProfileTenantScope,
} from '../../../types/profileManagement';
import type { ProfileManagementApi } from '../_lib/useManagementCatalog';
import { CloudCredentialPicker } from './CloudCredentialPicker';
import { cloudTranslator } from './cloudProfiles.locales';

type Target = { scope: ProfileTenantScope; name: string };
type Screen = { kind: 'create' } | { kind: 'edit' | 'delete' | 'defaults'; target: Target };
type Catalogs = Record<ProfileTenantScope, ManagementCatalog>;

/** Hosted-only presentation. Mount no memory, scripts or activity hooks on this host. */
export function CloudProfiles({
  api,
  orgEditable,
  embedded = false,
}: {
  api: ProfileManagementApi;
  orgEditable: boolean;
  embedded?: boolean;
}) {
  const locale = useLocale();
  const t = cloudTranslator(locale.startsWith('vi') ? 'vi' : locale.startsWith('zh') ? 'zh' : 'en');
  const id = useId();
  const [generation, setGeneration] = useState(0);
  const [loaded, setLoaded] = useState<{ api: ProfileManagementApi; catalogs?: Catalogs }>();
  const [screen, setScreen] = useState<Screen>();
  const [scope, setScope] = useState<ProfileTenantScope>('member');
  const [name, setName] = useState('');
  const [instructions, setInstructions] = useState('');
  const [detailGeneration, setDetailGeneration] = useState(0);
  const [detail, setDetail] = useState<ManagementProfileDetail>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const current = loaded?.api === api ? loaded : undefined;
  const catalogs = current?.catalogs;
  const refresh = () => setGeneration((value) => value + 1);
  useEffect(() => {
    const abort = new AbortController();
    void Promise.all(
      (['member', 'org'] as const).map(async (scope) => {
        const result = await api.management({ query: { scope }, signal: abort.signal });
        if (!result.ok || result.data.readiness !== 'ready') throw new Error('Catalog unavailable');
        return result.data;
      }),
    )
      .then(([member, org]) => {
        if (!abort.signal.aborted) setLoaded({ api, catalogs: { member, org } });
      })
      .catch(() => {
        if (!abort.signal.aborted) setLoaded({ api });
      });
    return () => abort.abort();
  }, [api, generation]);
  useEffect(() => {
    setDetail(undefined);
    if (screen?.kind !== 'edit') return;
    const abort = new AbortController();
    void api
      .managementProfile({ query: screen.target, signal: abort.signal })
      .then((result) => {
        if (abort.signal.aborted) return;
        if (!result.ok) {
          setError(t('failedHelp'));
          return;
        }
        setDetail(result.data);
        setName(result.data.identity?.name ?? result.data.name);
        setInstructions(result.data.persona.find(({ file }) => file === 'AGENTS.md')?.text ?? '');
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(t('failedHelp'));
      });
    return () => abort.abort();
    // Copy is selected by locale; changing language must not replace an editor draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, screen, detailGeneration]);
  const open = (next?: Screen) => {
    if (!writing.current) {
      setError('');
      setScreen(next);
    }
  };
  const label = (scope: ProfileTenantScope) => t(scope === 'member' ? 'private' : 'org');
  const matches = (
    catalog: ManagementCatalog,
    profile: ManagementProfileSummary | undefined,
    scope: ProfileTenantScope,
  ) => profile !== undefined && catalog.default?.name === profile.name && (catalog.default.scope ?? scope) === scope;
  const mutate = async (action: () => Promise<{ ok: boolean; status: number; error?: string }>) => {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await action();
      if (!result.ok) {
        setError(result.status === 409 ? t('conflict') : t('saveFailed'));
        return;
      }
      setScreen(undefined);
      refresh();
    } catch {
      setError(t('saveFailed'));
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };
  const selected =
    screen && 'target' in screen
      ? catalogs?.[screen.target.scope].profiles.find((profile) => profile.name === screen.target.name)
      : undefined;
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <main className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-4 py-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          {!embedded && <h1 className="text-2xl font-semibold text-po-hi">{t('profiles')}</h1>}
          {!screen && catalogs ? (
            <Button
              variant="primary"
              onClick={() => {
                setScope('member');
                setName('');
                setInstructions('');
                open({ kind: 'create' });
              }}
            >
              {t('create')}
            </Button>
          ) : null}
        </header>
        {error ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p role="alert" className="text-sm text-po-red">
              {error}
            </p>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setError('');
                refresh();
                setDetailGeneration((value) => value + 1);
              }}
            >
              {t('retry')}
            </Button>
          </div>
        ) : null}
        {!current ? (
          <LoadingState label={t('loading')} />
        ) : !catalogs ? (
          <EmptyState
            size="page"
            tone="error"
            title={t('failed')}
            description={t('failedHelp')}
            action={{ label: t('retry'), onAction: refresh }}
          />
        ) : !screen ? (
          <>
            <p className="text-sm text-po-dim">{t(orgEditable ? 'adminNotice' : 'memberNotice')}</p>
            {(['member', 'org'] as const).map((scope) => (
              <section key={scope} className="flex flex-col gap-3" aria-labelledby={`${id}-${scope}`}>
                <h2 id={`${id}-${scope}`} className="text-lg font-semibold text-po-hi">
                  {t(scope === 'member' ? 'privateGroup' : 'orgGroup')}
                </h2>
                {catalogs[scope].profiles.length === 0 ? (
                  <EmptyState title={t('empty')} description={t('emptyHelp')} />
                ) : (
                  catalogs[scope].profiles.map((profile) => {
                    const target = { scope, name: profile.name };
                    const displayName = profile.identity?.name ?? profile.name;
                    return (
                      <Panel key={profile.name} className="flex min-w-0 items-start justify-between gap-3 p-4">
                        <div className="flex min-w-0 flex-col gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-base font-semibold text-po-hi">{displayName}</h3>
                            <Badge tone={scope === 'member' ? 'magenta' : 'blue'}>{label(scope)}</Badge>
                            {matches(catalogs.member, profile, scope) ? <Badge>{t('memberDefault')}</Badge> : null}
                            {scope === 'org' && matches(catalogs.org, profile, scope) ? (
                              <Badge>{t('orgDefault')}</Badge>
                            ) : null}
                          </div>
                          <p className="text-sm text-po-dim">
                            {profile.identity?.role ?? t(scope === 'member' ? 'privateRole' : 'orgRole')}
                          </p>
                        </div>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="ghost" aria-label={`${t('actions')}: ${displayName} · ${label(scope)}`}>
                              ···
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent>
                            <DropdownMenuItem onSelect={() => open({ kind: 'defaults', target })}>
                              {t('defaults')}
                            </DropdownMenuItem>
                            {profile.editableSections.length > 0 ? (
                              <>
                                <DropdownMenuItem onSelect={() => open({ kind: 'edit', target })}>
                                  {t('edit')}
                                </DropdownMenuItem>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem
                                  variant="destructive"
                                  onSelect={() => open({ kind: 'delete', target })}
                                >
                                  {t('delete')}
                                </DropdownMenuItem>
                              </>
                            ) : null}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </Panel>
                    );
                  })
                )}
              </section>
            ))}
          </>
        ) : screen.kind === 'create' || screen.kind === 'edit' ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (screen.kind === 'create')
                void mutate(() =>
                  api.create({
                    query: { scope },
                    body: {
                      createOnly: true,
                      alias: `profile-${crypto.randomUUID().slice(0, 8)}`,
                      displayName: name.trim(),
                      preset: 'focused',
                      ...(instructions.trim() ? { playbook: instructions } : {}),
                    },
                  }),
                );
              else if (detail)
                void mutate(() =>
                  api.editProfileSections({
                    query: screen.target,
                    body: {
                      edits: [
                        { section: 'identity', revision: detail.revisions.identity, values: { name: name.trim() } },
                        { section: 'playbook', revision: detail.revisions.playbook, values: { text: instructions } },
                      ],
                    },
                  }),
                );
            }}
            className="mx-auto flex w-full max-w-xl flex-col gap-5 rounded-lg border border-po-border-soft bg-po-panel p-5"
          >
            <h2 className="text-xl font-semibold text-po-hi">{t(screen.kind === 'create' ? 'create' : 'edit')}</h2>
            {screen.kind === 'create' ? (
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-2 font-medium text-po-hi">{t('scope')}</legend>
                {(['member', ...(orgEditable ? ['org' as const] : [])] as const).map((value) => (
                  <label key={value} className="flex items-center gap-2 text-po-text">
                    <input
                      type="radio"
                      name={`${id}-scope`}
                      checked={scope === value}
                      onChange={() => setScope(value)}
                      disabled={busy}
                    />
                    {label(value)}
                  </label>
                ))}
                <p className="text-sm text-po-dim">{t('scopeHelp')}</p>
              </fieldset>
            ) : (
              <>
                <Badge className="self-start">{label(screen.target.scope)}</Badge>
                <p className="text-sm text-po-dim">{t('editHelp')}</p>
              </>
            )}
            {screen.kind === 'edit' && !detail ? (
              <LoadingState label={t('loading')} />
            ) : (
              <>
                <div className="flex flex-col gap-2">
                  <Label htmlFor={`${id}-name`}>{t('name')}</Label>
                  <Input
                    id={`${id}-name`}
                    required
                    maxLength={80}
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    disabled={busy}
                  />
                </div>
                <div className="flex flex-col gap-2">
                  <Label htmlFor={`${id}-instructions`}>{t('persona')}</Label>
                  <Textarea
                    id={`${id}-instructions`}
                    rows={4}
                    value={instructions}
                    onChange={(event) => setInstructions(event.target.value)}
                    disabled={busy}
                  />
                </div>
              </>
            )}
            {screen.kind === 'edit' && detail ? (
              <CloudCredentialPicker
                key={`${screen.target.scope}:${screen.target.name}`}
                api={api}
                scope={screen.target.scope}
                name={screen.target.name}
              />
            ) : null}
            <div className="flex flex-wrap justify-end gap-2 border-t border-po-border-soft pt-4">
              <Button type="button" variant="outline" disabled={busy} onClick={() => open()}>
                {t('cancel')}
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={busy || !name.trim() || (screen.kind === 'edit' && !detail)}
              >
                {t(screen.kind === 'create' ? 'create' : 'save')}
              </Button>
            </div>
          </form>
        ) : screen.kind === 'delete' ? (
          <Panel className="mx-auto flex w-full max-w-xl flex-col gap-4 p-5">
            <h2 className="text-xl font-semibold text-po-hi">
              {t('delete')}: {selected?.identity?.name ?? screen.target.name}?
            </h2>
            <Badge className="self-start">{label(screen.target.scope)}</Badge>
            <p className="text-base text-po-dim">{t('deleteWarning')}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={() => open()}>
                {t('cancel')}
              </Button>
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => void mutate(() => api.deleteProfile({ query: screen.target }))}
              >
                {t('delete')}
              </Button>
            </div>
          </Panel>
        ) : (
          <Panel className="mx-auto flex w-full max-w-xl flex-col gap-4 p-5">
            <h2 className="text-xl font-semibold text-po-hi">{t('defaults')}</h2>
            <p className="text-sm text-po-dim">{t('defaultHelp')}</p>
            {(['member', ...(orgEditable && screen.target.scope === 'org' ? ['org' as const] : [])] as const).map(
              (owner) => (
                <div key={owner} className="flex flex-wrap items-center justify-between gap-3">
                  <Label>{t(owner === 'member' ? 'memberDefault' : 'orgDefault')}</Label>
                  <Button
                    variant="outline"
                    disabled={busy || !catalogs[owner].defaultRevision}
                    onClick={() =>
                      void mutate(() =>
                        api.editDefault({
                          query: { scope: owner },
                          body: {
                            revision: catalogs[owner].defaultRevision,
                            profile: matches(catalogs[owner], selected!, screen.target.scope)
                              ? null
                              : owner === 'member' && screen.target.scope === 'org'
                                ? `org:${screen.target.name}`
                                : screen.target.name,
                          },
                        }),
                      )
                    }
                  >
                    {matches(catalogs[owner], selected!, screen.target.scope)
                      ? t('clearDefault')
                      : `${t('defaults')}: ${selected?.identity?.name ?? screen.target.name}`}
                  </Button>
                </div>
              ),
            )}
            <Button className="self-end" variant="outline" disabled={busy} onClick={() => open()}>
              {t('close')}
            </Button>
          </Panel>
        )}
      </main>
    </div>
  );
}
