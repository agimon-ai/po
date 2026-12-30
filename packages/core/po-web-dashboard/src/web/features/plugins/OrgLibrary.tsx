import { useT } from '@agimon-ai/po-core/web';
import { Button, Input } from '@agimon-ai/po-web-components';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';

import {
  changeOrgLibrary,
  libraryReleaseId,
  readOrgLibrary,
  uploadOrgLibrary,
  type LibrarySnapshot,
} from '../../lib/orgLibraryApi';
import { isSelfHostShell } from '../../lib/selfHostShell';
import {
  OrgLibraryView,
  type OrgLibraryItem,
  type OrgLibraryReview,
  type OrgLibraryTab,
  type OrgLibraryViewProps,
} from './OrgLibraryView';

const EMPTY: OrgLibraryItem = { id: '', name: '', version: '', enabled: false, desktop: false };

/** Product transport for the approved library View. No release metadata is inferred from archive filenames. */
export function OrgLibrary({
  embedded = false,
  organizationId,
  scopeSwitch,
}: { embedded?: boolean; organizationId?: string; scopeSwitch?: ReactNode } = {}) {
  const t = useT();
  const environment = isSelfHostShell() ? 'cloud' : 'desktop';
  const [snapshot, setSnapshot] = useState<LibrarySnapshot>();
  const [state, setState] = useState<OrgLibraryViewProps['state']>('loading');
  const [tab, setTab] = useState<OrgLibraryTab>('org');
  const personal = tab === 'personal';
  const [query, setQuery] = useState('');
  const [review, setReview] = useState<OrgLibraryReview>(null);
  const [selected, setSelected] = useState<OrgLibraryItem>(EMPTY);
  const [file, setFile] = useState<File>();
  const [kind, setKind] = useState<'agent' | 'runtime'>('agent');
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState(false);
  const pending = useRef(false);
  const generation = useRef(0);
  const load = useCallback(async () => {
    const token = ++generation.current;
    try {
      const next =
        personal && environment === 'cloud'
          ? await readOrgLibrary(environment, 'personal')
          : await readOrgLibrary(environment);
      if (token !== generation.current) return;
      if (next && organizationId !== undefined && next.org !== organizationId) {
        setSnapshot(undefined);
        setReview(null);
        setSelected(EMPTY);
        throw new Error(
          t('webDashboard.orgLibrary.changed', 'The active organization changed. Reopen Plugins to choose a space.'),
        );
      }
      setSnapshot(next ?? undefined);
      if (next === null) {
        setVerified(false);
        setState('signed-out');
        setNotice(undefined);
        setReview(null);
        setSelected(EMPTY);
        return;
      }
      setVerified(!next.offline);
      setState('ready');
      setNotice(
        next.offline
          ? t(
              'webDashboard.orgLibrary.offline',
              'The library is offline. Previously verified choices have not changed.',
            )
          : undefined,
      );
    } catch (error) {
      if (token !== generation.current) return;
      setVerified(false);
      setState('error');
      setNotice(
        error instanceof Error
          ? error.message
          : t('webDashboard.orgLibrary.failed', 'The library could not be reached.'),
      );
    }
  }, [environment, organizationId, personal, t]);
  useEffect(() => {
    void load();
    return () => {
      generation.current++;
    };
  }, [load]);

  const canManage =
    verified && (personal || environment === 'desktop' || snapshot?.role === 'owner' || snapshot?.role === 'admin');
  const items: OrgLibraryItem[] = (snapshot?.releases ?? [])
    .filter((pin) => (pin.personalOwner !== undefined) === personal)
    .map((pin) => ({
      id: libraryReleaseId(pin),
      name: pin.name,
      version: pin.version,
      enabled: !pin.removed && pin.enabled === true,
      desktop:
        pin.kind === 'runtime' &&
        (personal || (pin.cloud?.status !== 'runtime-ready' && pin.cloud?.status !== 'runtime-staging')),
      removed: pin.removed,
      publisher: pin.uploader,
      reason: pin.cloud?.reason,
      file: pin.integrity,
    }));
  // ponytail: "newer" is upload order, which the library appends to. Compare versions if out-of-order uploads appear.
  for (const [index, item] of items.entries()) {
    if (!item.enabled) continue;
    const update = items
      .slice(index + 1)
      .findLast(
        (entry) =>
          entry.name === item.name && !entry.removed && !(personal && environment === 'cloud' && entry.desktop),
      );
    if (update) item.update = update;
  }
  const format = file?.name.toLowerCase().endsWith('.zip') ? 'zip' : 'tgz';
  const confirm = async () => {
    if (pending.current || !canManage || !snapshot) return;
    pending.current = true;
    setBusy(true);
    try {
      if (review === 'zip' || review === 'tgz') {
        if (!file || environment !== 'cloud' || (!personal && snapshot.role === 'member')) return;
        if (personal) {
          if (!snapshot.personalOwner) return;
          await uploadOrgLibrary(snapshot.org, file, format, kind, {
            scope: 'personal',
            owner: snapshot.personalOwner,
          });
        } else await uploadOrgLibrary(snapshot.org, file, format, kind);
      } else {
        const target = review === 'update' ? selected.update : selected;
        const pin = snapshot.releases.find((entry) => libraryReleaseId(entry) === target?.id);
        if (!pin) return;
        const action =
          review === 'enable' || review === 'update'
            ? 'enable'
            : review === 'remove'
              ? 'disable'
              : review === 'remove-library'
                ? 'remove'
                : review === 'restore'
                  ? 'restore'
                  : undefined;
        if (!action) return;
        await changeOrgLibrary(environment, action, pin);
      }
      setReview(null);
      setFile(undefined);
      await load();
    } catch (error) {
      setNotice(
        error instanceof Error
          ? error.message
          : t('webDashboard.orgLibrary.changeFailed', 'The plugin choice could not be changed.'),
      );
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <OrgLibraryView
      role={snapshot?.role ?? 'member'}
      orgName={snapshot?.orgName ?? ''}
      environment={environment}
      embedded={embedded}
      tab={tab}
      onTabChange={(next) => {
        if (pending.current) return;
        if ((next === 'personal') !== personal) {
          generation.current++;
          setVerified(false);
          setState('loading');
          setSnapshot(undefined);
          setReview(null);
          setSelected(EMPTY);
          setFile(undefined);
          setNotice(undefined);
          setQuery('');
          setKind('agent');
        }
        setTab(next);
      }}
      state={state}
      releases={items}
      review={review}
      selected={selected}
      archive={{ ...EMPTY, file: file?.name }}
      query={query}
      onQueryChange={setQuery}
      notice={notice}
      busy={busy}
      canActivate={verified}
      scopeSwitch={scopeSwitch}
      libraryActions={environment === 'cloud' && canManage}
      confirmDisabled={!verified || busy}
      uploadContent={
        <div className="flex flex-col gap-3">
          <p>
            {t(
              'webDashboard.orgLibrary.chooseArchive',
              'Choose an archive. Package identity is validated by the server after upload. Uploading does not enable it.',
            )}
          </p>
          <div className="flex gap-2">
            <Button
              variant={kind === 'agent' ? 'subtle' : 'ghost'}
              onClick={() => setKind('agent')}
              aria-pressed={kind === 'agent'}
            >
              {t('webDashboard.orgLibrary.agent', 'Agent plugin')}
            </Button>
            <Button
              variant={kind === 'runtime' ? 'subtle' : 'ghost'}
              onClick={() => setKind('runtime')}
              aria-pressed={kind === 'runtime'}
            >
              {t('webDashboard.orgLibrary.runtime', 'Runtime plugin')}
            </Button>
          </div>
          <Input
            type="file"
            accept={kind === 'agent' ? '.zip,.tgz' : '.tgz'}
            aria-label={t('webDashboard.orgLibrary.archive', 'Plugin archive')}
            onChange={(event) => {
              const next = event.target.files?.[0];
              if (!next) return;
              if (
                (!next.name.toLowerCase().endsWith('.tgz') &&
                  !(kind === 'agent' && next.name.toLowerCase().endsWith('.zip'))) ||
                next.size > (next.name.toLowerCase().endsWith('.zip') ? 6 : 32) * 1024 * 1024
              ) {
                setNotice(
                  t(
                    'webDashboard.orgLibrary.invalidArchive',
                    'Choose a supported ZIP or tgz archive within the upload limit.',
                  ),
                );
                return;
              }
              setFile(next);
              setReview(next.name.toLowerCase().endsWith('.zip') ? 'zip' : 'tgz');
            }}
          />
        </div>
      }
      onReview={(next, item) => {
        if (busy || !canManage) return;
        if (environment === 'desktop' && next !== 'enable' && next !== 'update' && next !== 'remove') return;
        if (next === 'enable' && item) {
          const active = items.find((entry) => entry.enabled && entry.name === item.name && entry.id !== item.id);
          if (active) {
            setSelected({ ...active, update: item });
            setReview('update');
            return;
          }
        }
        if (item) setSelected(item);
        setReview(next);
      }}
      onClose={() => {
        if (!busy) {
          setReview(null);
          setFile(undefined);
        }
      }}
      onConfirm={() => void confirm()}
      onRetry={() => void load()}
      onProvenance={(item) => {
        const pin = snapshot?.releases.find((entry) => libraryReleaseId(entry) === item.id);
        if (pin)
          setNotice(
            JSON.stringify({
              issuer: pin.issuer,
              personalOwner: pin.personalOwner,
              org: pin.org,
              name: pin.name,
              version: pin.version,
              sha256: pin.sha256,
              integrity: pin.integrity,
              size: pin.size,
              uploader: pin.uploader,
            }),
          );
      }}
    />
  );
}
