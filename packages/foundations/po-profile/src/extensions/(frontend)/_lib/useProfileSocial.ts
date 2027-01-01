import type {
  ProfileOrganizationReadResult,
  ProfileOrganizationView,
  readProfileOrganization,
} from '@agimon-ai/po-core/web';
import { useEffect, useMemo, useRef, useState } from 'react';

import { MEMORY_EXCERPT_MAX } from '../../../constants/profileMemory';
import type {
  ManagementCatalog,
  ManagementMemoryHit,
  ManagementPlaybook,
  ManagementScript,
} from '../../../types/profileManagement';
import type { PlaybookSaveResult } from '../_components/profilePlaybookTypes';
import type { ProfileScriptReview, ProfileScriptsProps } from '../_components/profileScriptsTypes';
import {
  CHECK_IN_OPTIONS,
  type CheckInValues,
  type EditProfileValues,
  type NewProfileValues,
} from '../_components/profileSocialTypes';
import { editsFor, lockedFields, memoryItem, socialProfile } from './profileSocial';
import { useManagementCatalog, type ProfileManagementApi } from './useManagementCatalog';

const STATUS_REFRESH_MS = 30_000;
// ponytail: the list route pages ten at a time; ten pages covers a hand-curated memory. Page on scroll past that.
const MEMORY_PAGES_MAX = 10;
const MEMORY_TITLE_CHARS = 80;

/** Loads `load` for `key`, again on refresh, and drops answers for a key that is no longer current. */
function useResource<T>(
  key: string | object | undefined,
  load: (signal: AbortSignal) => Promise<T | undefined>,
  everyMs?: number,
) {
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<{ key: typeof key; data?: T }>();
  useEffect(() => {
    if (key === undefined) return;
    const abort = new AbortController();
    void load(abort.signal)
      .catch(() => undefined)
      .then((data) => {
        if (!abort.signal.aborted) setLoaded({ key, data });
      });
    const timer = everyMs ? setInterval(() => setRevision((value) => value + 1), everyMs) : undefined;
    return () => {
      abort.abort();
      if (timer) clearInterval(timer);
    };
    // `load` closes over values `key` already names.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, revision]);
  const current = loaded?.key === key ? loaded : undefined;
  return {
    data: current?.data,
    loading: key !== undefined && current === undefined,
    failed: current !== undefined && current.data === undefined,
    refresh: () => setRevision((value) => value + 1),
  };
}

function useProfileScripts(
  api: ProfileManagementApi | undefined,
  name: string | undefined,
  open: boolean,
): ProfileScriptsProps {
  const scope = useMemo(() => (open && api && name ? { api, name } : undefined), [open, api, name]);
  const [request, setRequest] = useState<{ scope: NonNullable<typeof scope>; script: ManagementScript }>();
  const [outcome, setOutcome] = useState<{
    scope: typeof scope;
    request: typeof request;
    kind: 'conflict' | 'actionError' | 'cleanupFailed';
  }>();
  const [busy, setBusy] = useState<ProfileScriptsProps['busy']>();
  const writing = useRef(false);
  const current = scope && request?.scope === scope ? request : undefined;
  const list = useResource(scope, async (signal) => {
    const result = await scope!.api.scripts({ query: { name: scope!.name }, signal });
    return result.ok ? result.data : undefined;
  });
  const source = useResource<ProfileScriptReview>(current, async (signal) => {
    const {
      scope: { api, name },
      script,
    } = current!;
    const query = { name, script: script.name };
    const result = await api.scriptSource({ query: { ...query, session: script.session }, signal });
    if (!result.ok) return undefined;
    if (script.session === undefined) return { source: result.data };
    // Read the destination even if absent from the list. A failed read is not proof of absence.
    signal.throwIfAborted();
    const permanent = await api.scriptSource({ query, signal });
    if (permanent.ok) return { source: result.data, permanent: permanent.data };
    if (permanent.status === 404) return { source: result.data };
    return undefined;
  });
  const reviewedOutcome = outcome?.scope === scope && outcome?.request === current ? outcome?.kind : undefined;

  return {
    scripts: list.data,
    loading: list.loading,
    error: !scope || list.failed,
    review: source.data,
    sourceLoading: source.loading,
    sourceError: source.failed,
    conflict: reviewedOutcome === 'conflict',
    actionError: reviewedOutcome === 'actionError',
    cleanupFailed: outcome?.scope === scope && outcome?.kind === 'cleanupFailed',
    busy,
    onOpen: (script) => {
      if (scope && !writing.current) setRequest({ scope, script });
    },
    onClose: () => {
      if (!writing.current) setRequest(undefined);
    },
    onRetrySource: () => {
      if (current && !writing.current) setRequest({ ...current });
    },
    onRefresh: () => {
      if (writing.current) return;
      setRequest(undefined);
      list.refresh();
    },
    onAction: async (action, reviewed) => {
      if (!scope || !current || reviewed !== source.data || writing.current || reviewedOutcome) return;
      const { name, api } = scope;
      const { name: script, session, revision } = reviewed.source;
      if ((action === 'remove') !== (session === undefined)) return;
      writing.current = true;
      setBusy(action);
      try {
        const result =
          action === 'promote'
            ? await api.promoteScript({
                query: { name },
                body: {
                  script,
                  session,
                  pendingRevision: revision,
                  permanentRevision: reviewed.permanent?.revision ?? null,
                },
              })
            : await api.removeScript({ query: { name, script, session, revision } });
        if (!result.ok) {
          setOutcome({
            scope,
            request: current,
            kind: result.status === 409 || result.status === 404 ? 'conflict' : 'actionError',
          });
          return;
        }
        setOutcome(
          result.data?.pendingRemoved === false ? { scope, request: current, kind: 'cleanupFailed' } : undefined,
        );
        setRequest((selected) => (selected === current ? undefined : selected));
        list.refresh();
      } catch {
        // A disconnected write may have finished. Require a fresh read before any retry.
        setOutcome({ scope, request: current, kind: 'actionError' });
      } finally {
        writing.current = false;
        setBusy(undefined);
      }
    },
  };
}
export type ProfileOrganizationState =
  | { readonly status: 'loading'; readonly data?: undefined; readonly refresh: () => void }
  | { readonly status: 'ready'; readonly data: ProfileOrganizationView; readonly refresh: () => void }
  | { readonly status: 'unsupported'; readonly data?: undefined; readonly refresh: () => void }
  | { readonly status: 'error'; readonly data?: undefined; readonly refresh: () => void };

function useProfileOrganization(
  readOrganization: typeof readProfileOrganization | undefined,
  request: ((input: string, init?: RequestInit) => Promise<Response>) | undefined,
  workspaceId: string | undefined,
  profile:
    | { readonly name: string; readonly origin: 'personal' | 'repository' | 'plugin'; readonly sourceId: string }
    | undefined,
  open: boolean,
): ProfileOrganizationState {
  const scope = useMemo(
    () =>
      open && readOrganization && request && profile
        ? {
            readOrganization,
            request,
            workspaceId,
            name: profile.name,
            origin: profile.origin,
            sourceId: profile.sourceId,
          }
        : undefined,
    [open, readOrganization, request, workspaceId, profile?.name, profile?.origin, profile?.sourceId],
  );
  const resource = useResource<ProfileOrganizationReadResult>(
    scope,
    async (signal) => {
      const current = scope!;
      const result = await current.readOrganization(
        current.request,
        {
          name: current.name,
          origin: current.origin,
          sourceId: current.sourceId,
          ...(current.workspaceId === undefined ? {} : { workspaceId: current.workspaceId }),
        },
        signal,
      );
      return result.status === 'error' ? undefined : result;
    },
    STATUS_REFRESH_MS,
  );
  if (!open) return { status: 'loading', refresh: resource.refresh };
  if (!readOrganization || !request) return { status: 'unsupported', refresh: resource.refresh };
  if (resource.loading) return { status: 'loading', refresh: resource.refresh };
  if (resource.failed || !resource.data) return { status: 'error', refresh: resource.refresh };
  if (resource.data.status === 'unsupported') return { status: 'unsupported', refresh: resource.refresh };
  if (resource.data.status !== 'ready') return { status: 'error', refresh: resource.refresh };
  return { status: 'ready', data: resource.data.data, refresh: resource.refresh };
}

/**
 * The social profile page: catalog, the selected profile with its live status and memory, and every action the
 * page offers. `api` serves detail, status, memory and scripts in the catalog's own scope. `hostApi` serves
 * profile-file writes, which a workspace page (`readOnly`) never offers.
 */
export function useProfileSocial({
  api,
  hostApi,
  readOnly,
  initialProfile,
  scriptsOpen = false,
  organizationOpen = false,
  organizationRequest,
  organizationWorkspaceId,
  readOrganization,
  startChat,
  locale,
  t,
}: {
  api: ProfileManagementApi | undefined;
  hostApi: ProfileManagementApi | undefined;
  readOnly: boolean;
  initialProfile?: string;
  scriptsOpen?: boolean;
  organizationOpen?: boolean;
  organizationRequest?: (input: string, init?: RequestInit) => Promise<Response>;
  organizationWorkspaceId?: string;
  readOrganization?: typeof readProfileOrganization;
  locale: string;
  t: typeof import('@agimon-ai/po-core/web').t;
  startChat?: (profile: string) => Promise<string | undefined>;
}) {
  const SAVE_FAILED = t('profile.error.save', 'Could not save. Try again.');
  const { catalog, unavailable, refresh } = useManagementCatalog(api);
  const [chosen, setChosen] = useState(initialProfile);
  const [awaitingCreate, setAwaitingCreate] = useState<{ name: string; catalog: ManagementCatalog | undefined }>();
  const [conflict, setConflict] = useState(false);
  const [messagePending, setMessagePending] = useState(false);
  const [messageError, setMessageError] = useState<string>();
  useEffect(() => {
    if (awaitingCreate && catalog !== awaitingCreate.catalog) setAwaitingCreate(undefined);
  }, [awaitingCreate, catalog]);
  const summaries = catalog?.profiles ?? [];
  const isAwaitingCreate = Boolean(
    awaitingCreate && chosen === awaitingCreate.name && catalog === awaitingCreate.catalog,
  );
  const directSummary = chosen !== undefined ? summaries.find(({ name }) => name === chosen) : undefined;
  const fallbackSummary = summaries.find(({ name }) => name === catalog?.default?.name) ?? summaries[0];
  const missing =
    !organizationOpen &&
    !isAwaitingCreate &&
    chosen !== undefined &&
    !directSummary &&
    catalog?.readiness === 'ready' &&
    summaries.length > 0
      ? chosen
      : undefined;
  const pending =
    !isAwaitingCreate &&
    chosen !== undefined &&
    !directSummary &&
    (catalog?.readiness === 'unavailable' || (organizationOpen && catalog?.readiness === 'ready'))
      ? chosen
      : undefined;
  const summary = isAwaitingCreate
    ? undefined
    : chosen === undefined
      ? fallbackSummary
      : (directSummary ?? (missing ? fallbackSummary : undefined));
  const name = summary?.name;
  const scope = (client: ProfileManagementApi | undefined) => (client && name ? name : undefined);

  const detail = useResource(scope(api), async (signal) => {
    const result = await api!.managementProfile({ query: { name: name! }, signal });
    return result.ok ? result.data : undefined;
  });
  const status = useResource(
    scope(api),
    async (signal) => {
      const result = await api!.profileStatus({ query: { name: name! }, signal });
      return result.ok ? result.data : undefined;
    },
    STATUS_REFRESH_MS,
  );
  const memory = useResource(scope(api), async (signal) => {
    const entries: ManagementMemoryHit[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MEMORY_PAGES_MAX; page += 1) {
      const result = await api!.memory({ query: { name: name!, ...(cursor ? { cursor } : {}) }, signal });
      if (!result.ok) return undefined;
      entries.push(...result.data.entries);
      cursor = result.data.nextCursor;
      if (!cursor) break;
    }
    return entries;
  });
  const scripts = useProfileScripts(api, name, scriptsOpen);
  const organization = useProfileOrganization(
    readOrganization,
    organizationRequest,
    organizationWorkspaceId,
    summary ? { name: summary.name, origin: summary.origin, sourceId: summary.sourceId } : undefined,
    organizationOpen,
  );
  const profiles = catalog
    ? summaries.map((entry) => socialProfile(t, entry, undefined, undefined, locale))
    : unavailable
      ? []
      : undefined;
  const selected =
    summary && detail.data
      ? { ...socialProfile(t, summary, detail.data, status.data, locale), memories: [] }
      : undefined;
  const editable =
    !readOnly && Boolean(hostApi) && Boolean(detail.data && Object.keys(lockedFields(detail.data)).length < 7);
  const canEditCheckIns = !readOnly && Boolean(hostApi) && Boolean(detail.data?.editableSections.includes('settings'));
  const isDefault = catalog?.default?.name === name;
  const canToggleDefault =
    !readOnly && Boolean(hostApi && catalog?.defaultRevision) && catalog?.default?.from !== 'repository';
  const reload = () => {
    setConflict(false);
    refresh();
    detail.refresh();
  };
  const hits = memory.data ?? [];

  async function saveSection(values: Record<string, unknown>, section: 'settings'): Promise<string | undefined> {
    const revision = detail.data?.revisions[section];
    if (!hostApi || !name || !revision) return SAVE_FAILED;
    const result = await hostApi.editProfile({ query: { name }, body: { section, revision, values } });
    if (result.status === 409)
      return t(
        'profile.error.thisProfileChangedElsewhereReloadAndTryAgain',
        'This profile changed elsewhere. Reload and try again.',
      );
    if (!result.ok) return result.status === 422 ? result.error || SAVE_FAILED : SAVE_FAILED;
    detail.refresh();
    status.refresh();
    return undefined;
  }

  return {
    profiles,
    unavailable,
    loading: catalog === undefined && !unavailable,
    name,
    defaultName: catalog?.default?.name,
    missing,
    pending,
    selected,
    detailState: isAwaitingCreate
      ? ('loading' as const)
      : name === undefined
        ? undefined
        : detail.failed
          ? ('failed' as const)
          : detail.loading
            ? ('loading' as const)
            : undefined,
    select: (next: string) => {
      setConflict(false);
      setMessageError(undefined);
      setAwaitingCreate(undefined);
      setChosen(next);
    },
    retry: () => (catalog ? detail.refresh() : refresh()),
    retryCatalog: refresh,
    retryDetail: detail.refresh,
    isDefault,
    editable,
    canEditCheckIns,
    canCreate: !readOnly && Boolean(hostApi) && catalog?.readiness === 'ready',
    canDelete: editable && detail.data?.origin === 'personal',
    canToggleDefault,
    conflict,
    reload,
    memories: hits.map((hit) => memoryItem(hit, locale, t)),
    memoryError: memory.failed ? t('profile.error.memoryCouldNotBeLoaded', 'Memory could not be loaded.') : undefined,
    memoryLoading: memory.loading,
    retryMemory: memory.refresh,
    scripts,
    organization,
    messagePending,
    messageError,
    message:
      startChat && name
        ? async () => {
            setMessagePending(true);
            setMessageError(
              await startChat(name).catch(() =>
                t('profile.error.couldNotStartAChatTryAgain', 'Could not start a chat. Try again.'),
              ),
            );
            setMessagePending(false);
          }
        : undefined,
    toggleDefault: async () => {
      if (!hostApi || !catalog?.defaultRevision || !name) return;
      const result = await hostApi.editDefault({
        body: { revision: catalog.defaultRevision, profile: isDefault ? null : name },
      });
      if (!result.ok)
        setMessageError(
          t(
            'profile.error.couldNotChangeTheDefaultProfileReloadAndTryAgain',
            'Could not change the default profile. Reload and try again.',
          ),
        );
      refresh();
    },
    remember: async (text: string, editingId?: string) => {
      if (!api || !name) return SAVE_FAILED;
      const existing = editingId ? hits.find(({ id }) => id === editingId) : undefined;
      if (editingId && !existing)
        return t(
          'profile.error.thisMemoryChangedElsewhereReloadAndTryAgain',
          'This memory changed elsewhere. Reload and try again.',
        );
      // A list hit holds an excerpt; saving it back would cut the rest of a longer memory.
      if (existing && existing.excerpt.length >= MEMORY_EXCERPT_MAX)
        return t('profile.error.thisMemoryIsTooLongToEditHere', 'This memory is too long to edit here.');
      const result = await api.writeMemory({
        query: { name },
        body: {
          title: (text.split('\n')[0] ?? text).slice(0, MEMORY_TITLE_CHARS),
          body: text,
          ...(existing ? { id: existing.id, expectedRevision: existing.revision } : {}),
        },
      });
      if (!result.ok)
        return result.status === 409
          ? t(
              'profile.error.thisMemoryChangedElsewhereReloadAndTryAgain',
              'This memory changed elsewhere. Reload and try again.',
            )
          : SAVE_FAILED;
      memory.refresh();
      return undefined;
    },
    forget: async (id: string) => {
      const existing = hits.find((hit) => hit.id === id);
      if (!api || !name || !existing) return SAVE_FAILED;
      const result = await api.forgetMemory({
        query: { name, id, revision: String(existing.revision) },
      });
      if (!result.ok)
        return t('profile.error.couldNotForgetThisMemoryTryAgain', 'Could not forget this memory. Try again.');
      memory.refresh();
      return undefined;
    },
    /** Shared playbooks live in a workspace, so only its page opens them. */
    playbooks:
      readOnly && api && name
        ? {
            read: async (reference: string, signal: AbortSignal): Promise<ManagementPlaybook | undefined> => {
              const result = await api.playbook({ query: { name, reference }, signal });
              return result.ok ? result.data : undefined;
            },
            save: async (reference: string, text: string, revision: string): Promise<PlaybookSaveResult> => {
              const result = await api.writePlaybook({ query: { name, reference }, body: { text, revision } });
              return result.ok ? 'saved' : result.status === 409 ? 'conflict' : 'failed';
            },
          }
        : undefined,
    saveCheckIns: ({ enabled, interval, prompt }: CheckInValues) => {
      const period = CHECK_IN_OPTIONS.find(({ id }) => id === interval)?.period;
      return saveSection(
        {
          wake: enabled && period ? { period, ...(prompt ? { prompt } : {}) } : null,
        },
        'settings',
      );
    },
    saveEdit: async (values: EditProfileValues): Promise<string | undefined> => {
      if (!hostApi || !name || !detail.data || !selected) return SAVE_FAILED;
      const edits = editsFor(detail.data, selected, values);
      if (!edits.length) return undefined;
      const result = await hostApi.editProfileSections({ query: { name }, body: { edits } });
      if (result.status === 409) {
        setConflict(true);
        return t('profile.error.thisProfileChangedElsewhere', 'This profile changed elsewhere.');
      }
      if (!result.ok) return result.status === 500 && result.error ? result.error : SAVE_FAILED;
      refresh();
      detail.refresh();
      return undefined;
    },
    create: async ({ displayName, alias, preset, routine, checkIn }: NewProfileValues): Promise<string | undefined> => {
      if (!hostApi) return SAVE_FAILED;
      const period = CHECK_IN_OPTIONS.find(({ id }) => id === checkIn)?.period;
      const result = await hostApi.create({
        body: {
          createOnly: true,
          alias,
          displayName,
          preset,
          ...(routine ? { playbook: routine } : {}),
          ...(period ? { wake: { period } } : {}),
        },
      });
      if (!result.ok)
        return result.status === 409
          ? t('profile.error.thatHandleIsAlreadyTakenTryAnotherName', 'That handle is already taken. Try another name.')
          : result.status === 422 && result.error
            ? result.error
            : t('profile.error.couldNotCreateTheProfileTryAgain', 'Could not create the profile. Try again.');
      setAwaitingCreate({ name: result.data.name, catalog });
      refresh();
      setChosen(result.data.name);
      return undefined;
    },
    remove: async (): Promise<string | undefined> => {
      if (!hostApi || !name) return SAVE_FAILED;
      const result = await hostApi.deleteProfile({ query: { name } });
      if (!result.ok && result.status !== 404)
        return (
          result.error ||
          t('profile.error.couldNotDeleteTheProfileTryAgain', 'Could not delete the profile. Try again.')
        );
      setAwaitingCreate(undefined);
      setChosen(undefined);
      refresh();
      return undefined;
    },
  };
}

export type ProfileSocialState = ReturnType<typeof useProfileSocial>;
