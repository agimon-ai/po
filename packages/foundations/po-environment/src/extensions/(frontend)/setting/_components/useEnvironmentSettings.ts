import { useCallback, useEffect, useRef, useState } from 'react';

import type { api } from '../../../../../generated/client';
import type { EnvironmentAdministration, EnvironmentSettings } from '../../../../types/environmentSettings';
import type { EnvironmentSlotProps } from '../../../../types/environmentSlot';

export type Translate = (key: string, fallback: string) => string;
type Setting = EnvironmentAdministration['viewSettings']['settings'][number];
type Grant = EnvironmentAdministration['revokeGrant'];
type State =
  | { status: 'loading' | 'unavailable' }
  | { status: 'ready'; settings: EnvironmentSettings }
  | { status: 'error'; error: string };
type Routes = typeof api.host;
type Route = Routes[keyof Routes];
export function settingInput(type: Setting['type'], draft: string) {
  if (type === 'string') return draft;
  if (type === 'boolean') return draft === 'true' ? true : draft === 'false' ? false : undefined;
  return draft.trim() && Number.isFinite(Number(draft)) ? Number(draft) : undefined;
}
export function profileKey(label: string) {
  return label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^[^a-z]+/u, '')
    .slice(0, 32)
    .replace(/-+$/u, '');
}
interface Details {
  id: string;
  settings: Setting[];
  defaults: Setting[];
  grants: Grant[];
  variables?: EnvironmentAdministration['viewVariables'];
}
export async function readDetails(
  request: EnvironmentSlotProps['request'],
  id: string,
  routes: Routes,
  section?: 'variables' | 'settings' | 'access',
): Promise<Details> {
  async function get<T>(route: Route, profile?: string) {
    const response = await request(route.url({ params: { id: profile ?? '' } }));
    if (!response.ok) throw new Error('Environment request failed');
    return (await response.json()) as T;
  }
  if (section === 'variables')
    return {
      id,
      settings: [],
      defaults: [],
      grants: [],
      variables: await get<EnvironmentAdministration['viewVariables']>(routes.viewVariables, id),
    };
  const [selected, fallback, access] = await Promise.all([
    section === 'access' ? undefined : get<EnvironmentAdministration['viewSettings']>(routes.viewSettings, id),
    section === 'access' || id === 'default'
      ? undefined
      : get<EnvironmentAdministration['viewSettings']>(routes.viewSettings, 'default'),
    section === 'settings' ? undefined : get<EnvironmentAdministration['listGrants']>(routes.listGrants),
  ]);
  return {
    id,
    settings: selected?.settings ?? [],
    defaults: fallback?.settings ?? [],
    grants: (access?.grants ?? []).filter((g) => g.targetId === id && g.state === 'active' && g.expiresAt > Date.now()),
  };
}
export function useEnvironmentSettings(props: EnvironmentSlotProps, t: Translate, routes: Routes) {
  const { query, onQueryChange, onViewChange, request, environmentId: id, canManage, onSelectEnvironment } = props;
  const { explorer } = props;
  const section = explorer?.section;
  const [grant, setGrant] = useState<Grant>();
  const [preference, setPreference] = useState<string>();
  const [state, setState] = useState<State>({ status: 'loading' });
  const [details, setDetails] = useState<Details | null>();
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string }>();
  const [newLabel, setNewLabel] = useState('');
  const [newKey, setNewKey] = useState('');
  const [renaming, setRenaming] = useState<{ id: string; label: string }>();
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const [page, setPage] = useState<'browse' | 'catalog' | 'create'>('browse');
  const [editing, setEditing] = useState<{ setting: Setting; draft: string; confirmReset?: boolean }>();
  const [conflict, setConflict] = useState(false);
  const inDetail =
    state.status === 'ready' &&
    (page === 'catalog' || (canManage && (page === 'create' || !!editing || !!grant)) || conflict);
  useEffect(() => {
    onViewChange(inDetail ? 'detail' : 'browse');
    return () => onViewChange(undefined);
  }, [inDetail, onViewChange]);
  const active = useRef<AbortController | undefined>(undefined);
  const writing = useRef(false);
  const resetDialog = useCallback(() => {
    setEditing(undefined);
    setRenaming(undefined);
    setConfirmDelete(undefined);
    setPreference(undefined);
    setGrant(undefined);
    setPage('browse');
    setNewKey('');
    setNewLabel('');
  }, []);
  const load = useCallback(
    async (reconcile = false) => {
      active.current?.abort();
      const controller = new AbortController();
      active.current = controller;
      const { signal } = controller;
      if (!reconcile) setDetails(undefined);
      if (section) {
        if (!reconcile) resetDialog();
      } else {
        setEditing(undefined);
        setRenaming(undefined);
        setConfirmDelete(undefined);
      }
      try {
        const response = await request(routes.settings.url());
        if (signal.aborted) return;
        if (response.status === 404) {
          setState({ status: 'unavailable' });
          return;
        }
        if (!response.ok) throw new Error('Catalog unavailable');
        const settings = (await response.json()) as EnvironmentSettings;
        if (signal.aborted) return;
        setState({ status: 'ready', settings });
        const selected = settings.profiles.find((p) => p.id === id);
        if (selected) onSelectEnvironment(id, selected.label);
        if (canManage && selected && section !== 'secrets') {
          try {
            const data = await readDetails(request, id, routes, section);
            if (!signal.aborted) setDetails(data);
          } catch {
            // Null shows the details error with Retry, without discarding the catalog.
            if (!signal.aborted) setDetails(null);
          }
        }
      } catch {
        // Replace stale settings with a retryable error, never the raw response.
        if (!signal.aborted)
          setState({ status: 'error', error: t('environment.settings.failed', 'Could not load environments.') });
      }
    },
    [request, id, canManage, t, routes, onSelectEnvironment, section, resetDialog],
  );
  useEffect(() => {
    setNotice(undefined);
    setConflict(false);
    setState({ status: 'loading' });
    void load();
    return () => active.current?.abort();
  }, [load]);
  const generation = active.current;
  const locked = () => !generation || generation.signal.aborted || writing.current || explorer?.busy;
  const profiles = state.status === 'ready' ? state.settings.profiles : [];
  const write = async (
    key: string,
    route: Route,
    target: string,
    input: Record<string, unknown>,
    revision?: number,
  ) => {
    if (conflict || !canManage || locked() || state.status !== 'ready') return false;
    writing.current = true;
    setBusy(key);
    setNotice(undefined);
    const signal = active.current?.signal;
    try {
      const response = await props.requestWithStepUp(route.url({ params: { id: target } }), {
        signal: signal as RequestInit['signal'],
        method: route.spec.method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...input, expectedRevision: revision ?? state.settings.revision }),
      });
      if (signal?.aborted) return false;
      if (response.status >= 500) throw new Error('Change not confirmed');
      if (!response.ok) {
        setNotice({
          tone: 'error',
          text:
            response.status === 409
              ? t('environment.settings.changed', 'Changed elsewhere. Review the latest version.')
              : route === routes.deleteProfile && response.status === 422
                ? t(
                    'environment.settings.blocked',
                    'Still in use or usage could not be verified. Check pinned sessions, saved values and plugin access.',
                  )
                : t('environment.settings.refused', 'Change refused. Check your access and the entered values.'),
        });
        if (response.status === 409) {
          setEditing(undefined);
          setRenaming(undefined);
          setConfirmDelete(undefined);
          if (section) resetDialog();
          setConflict(true);
        }
        return false;
      }
      setNotice({ tone: 'success', text: t('environment.settings.saved', 'Changes saved.') });
      await load(true);
      if (section) resetDialog();
      return true;
    } catch {
      // A failed response may follow a committed write. Reconcile without replaying it.
      if (!signal?.aborted) {
        setNotice({
          tone: 'error',
          text: t(
            'environment.settings.unknown',
            'Change not confirmed. Check the latest version before trying again.',
          ),
        });
        await load(true);
        if (section) resetDialog();
      }
      return false;
    } finally {
      writing.current = false;
      setBusy(undefined);
    }
  };
  const create = async () => {
    if (
      !newLabel.trim() ||
      !/^[a-z][a-z0-9-]{0,31}$/u.test(newKey) ||
      profiles.some((p) => p.key === newKey || p.label.toLowerCase() === newLabel.trim().toLowerCase())
    )
      return false;
    const ok = await write('create', routes.createProfile, '', { key: newKey.trim(), label: newLabel.trim() });
    if (ok) {
      setNewLabel('');
      setNewKey('');
      if (!section) setPage('catalog');
    }
    return ok;
  };
  return {
    state,
    notice,
    busy,
    newKey,
    newLabel,
    renaming: canManage ? renaming : undefined,
    confirmDelete: canManage ? confirmDelete : undefined,
    setNewKey,
    setNewLabel,
    setRenaming: (next: typeof renaming) => setRenaming(next),
    setConfirmDelete: (next: string | undefined) => setConfirmDelete(next),
    create,
    rename: async () =>
      renaming &&
      renaming.id !== 'default' &&
      renaming.label.trim() &&
      !profiles.some((p) => p.id !== renaming.id && p.label.toLowerCase() === renaming.label.trim().toLowerCase())
        ? write('rename:' + renaming.id, routes.updateProfile, renaming.id, { label: renaming.label.trim() })
        : false,
    remove: async (target: string) =>
      target !== 'default' &&
      state.status === 'ready' &&
      target !== state.settings.defaultId &&
      confirmDelete === target &&
      write('delete:' + target, routes.deleteProfile, target, {}),
    makeDefault: async (profileId: string) =>
      (!section || preference === profileId) && write('default:' + profileId, routes.setDefault, '', { profileId }),
    reload: async () => {
      if (writing.current) return;
      setState({ status: 'loading' });
      setConflict(false);
      setNotice(undefined);
      await load();
    },
    admin: {
      explorer,
      grant,
      setGrant,
      preference,
      setPreference,
      close: () => {
        if (!writing.current) {
          resetDialog();
          setNotice(undefined);
        }
      },
      query,
      onQueryChange,
      conflict,
      inDetail,
      id,
      canManage,
      page: canManage || page !== 'create' ? page : ('browse' as const),
      setPage: (next: typeof page) => {
        setNotice(undefined);
        setRenaming(undefined);
        setConfirmDelete(undefined);
        setPage(next);
      },
      onSelectEnvironment: (next: string, label?: string) => {
        if (!locked()) onSelectEnvironment(next, label);
      },
      details: details?.id === id ? details : details === null ? null : undefined,
      editing,
      setEditing,
      saveVariables: async (variables: EnvironmentAdministration['writeVariables']['variables']) =>
        section === 'variables' &&
        details?.id === id &&
        !!details.variables &&
        write('variables', routes.writeVariables, id, { variables }, details.variables.revision),
      save: async (setting: Setting, reset: boolean) =>
        details?.id === id &&
        details.settings.includes(setting) &&
        editing?.setting === setting &&
        (reset || settingInput(setting.type, editing.draft) !== undefined) &&
        write(
          'setting',
          reset ? routes.resetSetting : routes.writeSetting,
          id,
          {
            caller: setting.caller,
            key: setting.key,
            ...(reset ? {} : { value: settingInput(setting.type, editing?.draft ?? '') }),
          },
          setting.revision,
        ),
      revoke: async (target: Grant) =>
        (!section || target === grant) &&
        details?.id === id &&
        details.grants.includes(target) &&
        write('revoke', routes.revokeGrant, target.requestId, {}, target.revision),
    },
  };
}
type Model = ReturnType<typeof useEnvironmentSettings>;
export type EnvironmentSettingsModel = Omit<Model, 'admin'> & Partial<Pick<Model, 'admin'>>;
export interface EnvironmentViewProps {
  model: EnvironmentSettingsModel;
}
export function isEnvironmentSlot(input: unknown): input is EnvironmentSlotProps {
  if (!input || typeof input !== 'object') return false;
  const props = input as Partial<EnvironmentSlotProps>;
  const { explorer } = props;
  if (explorer !== undefined) {
    if (!explorer || typeof explorer !== 'object' || Array.isArray(explorer)) return false;
    if (explorer.busy !== undefined && typeof explorer.busy !== 'boolean') return false;
    const { section, secretCount } = explorer;
    if (section !== 'secrets' && section !== 'variables' && section !== 'settings' && section !== 'access')
      return false;
    if (typeof explorer.onSectionChange !== 'function') return false;
    if (secretCount !== undefined && (!Number.isInteger(secretCount) || secretCount < 0)) return false;
  }
  return (
    typeof props.query === 'string' &&
    typeof props.onQueryChange === 'function' &&
    typeof props.onViewChange === 'function' &&
    typeof props.environmentId === 'string' &&
    typeof props.canManage === 'boolean' &&
    typeof props.onSelectEnvironment === 'function' &&
    typeof props.request === 'function' &&
    typeof props.requestWithStepUp === 'function'
  );
}
