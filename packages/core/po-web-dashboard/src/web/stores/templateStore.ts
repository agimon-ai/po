import { HOST_SLOTS, NO_BACKDROP } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { useEffect, useLayoutEffect, useMemo, useState } from 'react';

import type { SettingsConfigView } from '../../types/settings';
import { splitHostId } from '../lib/hostIdentity';
import { hostSlotFills, hostWebTemplateCatalog, webPluginRegistryRevision } from '../lib/pluginRegistry';
import { readSettingsConfig, writeSettingsValue } from '../lib/settingsApi';
import { backdropId, type InstalledWebTemplate } from '../lib/templateCatalog';
import { checkTemplateGraphics, type GraphicsResult } from '../lib/templateGraphics';
import { onHubConnected } from '../lib/transport';
import { traceStore } from '../lib/uiTrace';

export interface TemplateConfiguration {
  config?: SettingsConfigView;
  error?: string;
  loading: boolean;
  saving: boolean;
  stale?: boolean;
}

const EMPTY: TemplateConfiguration = { loading: true, saving: false };
const HOST = 'host';
const KEY = 'web.template';
const BACKDROP_KEY = 'web.backdrop';
const requests = new Map<string, number>();
const pendingRequests = new Map<string, Promise<void>>();

/** Preferences belong to Po config; this store caches only scoped API responses. */
export const templateStore = traceStore('templates', new Store<Record<string, TemplateConfiguration>>({}));

function scopeKey(workspaceId?: string): string {
  return workspaceId === undefined ? HOST : `workspace:${workspaceId}`;
}

function settingsTarget(workspaceId?: string): [string | undefined, string?] {
  const remote = workspaceId && splitHostId(workspaceId);
  return remote ? [remote.localId, remote.hostId] : [workspaceId];
}

function patch(key: string, update: Partial<TemplateConfiguration>): void {
  templateStore.setState((state) => ({ ...state, [key]: { ...(state[key] ?? EMPTY), ...update } }));
}

export function refreshTemplateConfiguration(workspaceId?: string): Promise<void> {
  const key = scopeKey(workspaceId);
  const request = (requests.get(key) ?? 0) + 1;
  requests.set(key, request);
  patch(key, { loading: true, error: undefined });
  const pending = (async () => {
    try {
      const result = await readSettingsConfig('', [KEY, BACKDROP_KEY], ...settingsTarget(workspaceId));
      if (requests.get(key) !== request) return;
      if (result.ok) patch(key, { config: result.config, stale: false, loading: false, error: undefined });
      else patch(key, { loading: false, error: result.error });
    } catch (error) {
      if (requests.get(key) === request)
        patch(key, { loading: false, error: error instanceof Error ? error.message : String(error) });
    } finally {
      if (requests.get(key) === request) pendingRequests.delete(key);
    }
  })();
  pendingRequests.set(key, pending);
  return pending;
}

/** Initial consumers share a read and reuse resolved config; explicit refreshes can supersede it. */
export function ensureTemplateConfiguration(workspaceId?: string): Promise<void> {
  const key = scopeKey(workspaceId);
  return (
    pendingRequests.get(key) ??
    (templateStore.state[key]?.config === undefined ? refreshTemplateConfiguration(workspaceId) : Promise.resolve())
  );
}

export function useTemplateConfiguration(workspaceId?: string): TemplateConfiguration {
  const key = scopeKey(workspaceId);
  const entry = useStore(templateStore, (state) => state[key] ?? EMPTY);
  useEffect(() => {
    void ensureTemplateConfiguration(workspaceId);
    return onHubConnected(() => {
      if (templateStore.state[key]?.stale || templateStore.state[key]?.saving) return;
      void (pendingRequests.get(key) ?? refreshTemplateConfiguration(workspaceId));
    });
  }, [key, workspaceId]);
  return entry;
}

/** The actual app can differ from the server decision in this browser. */
export const runningTemplateStore = new Store<{ template?: InstalledWebTemplate; owner: object } | undefined>(
  undefined,
);

export function useTemplateGraphics(
  template: InstalledWebTemplate | undefined,
  owner: unknown,
  revision: number,
  automatic: boolean,
) {
  const profile = template?.graphics;
  const token = useMemo(() => ({}), [owner, revision, template?.id, template?.pluginId, template?.app, profile]);
  const [result, setResult] = useState<{ token: object; status: GraphicsResult | 'checking' }>();
  const status = result?.token === token ? result.status : 'idle';
  const [request, setRequest] = useState<{ token: object }>();
  useEffect(() => {
    if (!profile || (!automatic && request?.token !== token)) return;
    let active = true;
    setResult({ token, status: 'checking' });
    void checkTemplateGraphics(profile).then((status) => {
      if (active) setResult({ token, status });
    });
    return () => {
      active = false;
    };
  }, [profile, token, automatic, request]);
  return {
    status,
    check: () => setRequest({ token }),
    reset: () => {
      setRequest(undefined);
      setResult(undefined);
    },
  };
}

/** A pending graphics check must not write after its initiating surface changes. */
export function useTemplateSaveOwner(target: unknown, revision: number, disabled: boolean, choice?: string) {
  const owner = useMemo(() => ({ active: false }), [target, revision, disabled, choice]);
  useLayoutEffect(() => {
    owner.active = !disabled;
    return () => {
      owner.active = false;
    };
  }, [owner, disabled]);
  return () => owner.active;
}

/**
 * Only the host chooses a template; workspaces contribute templates to its list. Refuse unavailable choices
 * before attempting the existing authorized, hash-checked write.
 */
export async function saveTemplateDefault(id: string | null, current?: () => boolean): Promise<boolean> {
  const candidate = id === null ? undefined : findHostTemplate(id);
  if (current && !current()) return false;
  return await saveWebChoice('template', id, id === null || !!candidate, undefined, candidate, current);
}

function findHostTemplate(id: string | null): InstalledWebTemplate | undefined {
  return hostWebTemplateCatalog().templates.find((template) => template.id === id);
}

/** `null` clears the choice so Po's bamboo shows; `none` shows no background. */
export async function saveBackdropDefault(choice: string | null, workspaceId?: string): Promise<boolean> {
  const available =
    choice === null ||
    choice === NO_BACKDROP ||
    hostSlotFills(HOST_SLOTS.backdrop).some((fill) => backdropId(fill) === choice);
  return await saveWebChoice('backdrop', choice, available, workspaceId);
}

async function saveWebChoice(
  field: 'template' | 'backdrop',
  value: string | null,
  available: boolean,
  workspaceId: string | undefined,
  candidate?: InstalledWebTemplate,
  current?: () => boolean,
): Promise<boolean> {
  const key = scopeKey(workspaceId);
  const entry = templateStore.state[key];
  if (entry?.saving || entry?.stale || entry?.loading) return false;
  if (entry?.config === undefined) {
    patch(key, { error: `Load the configuration before saving a ${field} default.` });
    return false;
  }
  if (!available) {
    patch(key, { error: `That ${field} is no longer available in this composition.` });
    return false;
  }
  const scope = workspaceId === undefined ? 'host' : 'repository';
  patch(key, { saving: true, error: undefined });
  if (candidate?.graphics) {
    const revision = webPluginRegistryRevision();
    const started = templateStore.state[key];
    const { app, pluginId, graphics } = candidate;
    const result = await checkTemplateGraphics(graphics);
    const admitted = findHostTemplate(value);
    const valid =
      started === templateStore.state[key] &&
      revision === webPluginRegistryRevision() &&
      (!current || current()) &&
      admitted?.app === app &&
      admitted?.pluginId === pluginId &&
      admitted?.graphics === graphics;
    if (!valid || result !== 'ready') {
      if (templateStore.state[key]?.saving)
        patch(key, {
          saving: false,
          ...(valid
            ? { error: 'This browser could not run the WebGL2 graphics check. Check compatibility and try again.' }
            : {}),
        });
      return false;
    }
  }
  const result = await writeSettingsValue(
    {
      repoRoot: entry.config.repoRoot,
      scope,
      keyPath: ['web', field],
      value,
      expectedHash: entry.config.hashes[scope],
    },
    ...settingsTarget(workspaceId),
  ).catch((error: unknown) => ({
    ok: false as const,
    stale: false,
    error: error instanceof Error ? error.message : String(error),
  }));
  if (!result.ok) {
    // Keep the conflict visible. A reload is explicit, never an automatic overwrite.
    patch(key, { saving: false, stale: result.stale, error: result.error });
    return false;
  }
  requests.set(key, (requests.get(key) ?? 0) + 1);
  pendingRequests.delete(key);
  patch(key, { config: result.config, saving: false, loading: false, error: undefined });
  // Workspace views may inherit a newly saved host value.
  if (workspaceId === undefined) {
    await Promise.all(
      Object.keys(templateStore.state)
        .filter(
          (cached) =>
            cached.startsWith('workspace:') &&
            !splitHostId(cached.slice('workspace:'.length)) &&
            !templateStore.state[cached]?.stale,
        )
        .map((cached) => refreshTemplateConfiguration(cached.slice('workspace:'.length))),
    );
  }
  return true;
}

export function configuredTemplate(entry: TemplateConfiguration): string | undefined {
  return entry.config?.values[KEY]?.value;
}

export function configuredBackdrop(entry: TemplateConfiguration): string | undefined {
  return entry.config?.values[BACKDROP_KEY]?.value;
}
