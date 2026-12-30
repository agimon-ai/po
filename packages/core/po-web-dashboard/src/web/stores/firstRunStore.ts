import { t } from '@agimon-ai/po-core/web';
import { fetchWithStepUp } from '@agimon-ai/po-web-security/browser';
import { useNavigate } from '@tanstack/react-router';
import { Effect } from 'effect';
import { useCallback, useEffect, useRef, useState } from 'react';

import { listProviders } from '../lib/authApi';
import { ensureStarterProfiles, readPersonName, saveStarterAboutYou } from '../lib/firstRunProfile';
import { rememberFirstSessionWelcome } from '../lib/firstSessionWelcome';
import { ensureHomeCoordinator } from '../lib/hubApi';
import { reloadWebTemplateDecision } from '../lib/pluginCompositions';
import { readSettingsConfig, writeSettingsValue } from '../lib/settingsApi';
import { isConnectedModel, type SetupStatus } from '../lib/setupChecklist';
import { starterPoCopy, type StarterPo } from '../lib/starterPos';
import { updateComposerState } from './composerStore';
import { submitComposerDraft } from './composerSubmissionStore';
import { useModelTiersReady } from './providerAttentionStore';
import { whenSessionReady } from './sessionsStore';
import { invokeModeAction } from './sessionStore';

const resolveFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
) => fetcher(input, init);

const TEMPLATE_KEY = ['web', 'template'];
const HELP_MODE = 'help';

type Navigate = ReturnType<typeof useNavigate>;

async function writeHost(
  keyPath: readonly string[],
  value: string | null,
  expectedHash: string,
): Promise<Awaited<ReturnType<typeof writeSettingsValue>>> {
  return writeSettingsValue({ repoRoot: '', scope: 'host', keyPath, value, expectedHash });
}

/**
 * The Po's home coordinator, then the first task, then its layout. The layout goes
 * last because switching templates replaces this page. With `helpMode`, the coordinator turns Help
 * mode on as soon as it is ready. `onOpen` hears the new session before the page moves to it.
 * Answers an error to show, or undefined once the coordinator is open.
 */
export async function finishOnboarding({
  bundle,
  agent,
  draft,
  navigate,
  helpMode = false,
  keepLayout = false,
  onOpen,
}: {
  bundle: Pick<StarterPo, 'template'>;
  agent: { alias: string; name?: string; model?: { id: string } };
  draft: string;
  navigate: Navigate;
  helpMode?: boolean;
  /** Opens the Po in the current layout, as the first chat's checklist does for a Po added later. */
  keepLayout?: boolean;
  onOpen?: (sessionId: string) => void;
}): Promise<string | undefined> {
  const before = await readSettingsConfig('', [TEMPLATE_KEY.join('.')]);
  if (!before.ok) return before.error;
  const coordinator = await ensureHomeCoordinator({
    profile: agent.alias,
    name: agent.name ?? agent.alias,
    ...(agent.model === undefined ? {} : { model: agent.model.id }),
  });
  if (!('sessionId' in coordinator)) return coordinator.error;
  const sessionId = coordinator.sessionId;
  onOpen?.(sessionId);
  if (draft !== '') updateComposerState(sessionId, (state) => ({ ...state, draft, caret: draft.length }));
  const ready =
    draft === '' && !helpMode
      ? Promise.resolve()
      : whenSessionReady(sessionId, async () => {
          // The mode's own activate action over the modes API, as the mode menu sends it: a mode already on stays on.
          if (helpMode) await invokeModeAction(HELP_MODE, 'activate', sessionId);
          if (draft !== '') await submitComposerDraft(sessionId, 'submit');
        });
  await navigate({ to: '/session/$sessionId', params: { sessionId } });
  if (keepLayout || before.config.values[TEMPLATE_KEY.join('.')]?.value === bundle.template) return undefined;
  // The coordinator's arrival already replaced this flow, so a layout failure has nowhere to show:
  // the person keeps this layout and can pick another in Settings.
  await ready;
  const current = await readSettingsConfig('', []);
  if (!current.ok) return undefined;
  const saved = await writeHost(TEMPLATE_KEY, bundle.template, current.config.hashes.host);
  // A saved layout that fails to swap in now still applies on the next load.
  if (!saved.ok) return undefined;
  await reloadWebTemplateDecision().catch(() => undefined);
  // The new layout starts on its own home page, so take the person back to their Po.
  await navigate({ to: '/session/$sessionId', params: { sessionId } });
  return undefined;
}

/** The panda as a PNG data URL for the profile; undefined if it cannot be read, so the Po starts without one. */
async function avatarDataUrl(path: string): Promise<string | undefined> {
  try {
    const response = await resolveFetch(path);
    if (!response.ok) return undefined;
    const blob = await response.blob();
    return await Effect.runPromise(
      Effect.callback<string | undefined>((resume) => {
        const reader = new FileReader();
        reader.onload = () => resume(Effect.succeed(typeof reader.result === 'string' ? reader.result : undefined));
        reader.onerror = () => resume(Effect.undefined);
        reader.readAsDataURL(blob);
        return Effect.sync(() => {
          reader.abort();
        });
      }),
    );
  } catch {
    return undefined;
  }
}

/** Creates all starter Po profiles (chosen first) with their pandas. Answers an error to show, or undefined. */
export async function createPoProfile(po: StarterPo): Promise<string | undefined> {
  const failed = await ensureStarterProfiles(po, fetchWithStepUp, (entry) => avatarDataUrl(entry.avatar));
  return failed === undefined
    ? undefined
    : t('webDashboard.onboarding.profileFailed', "{name} couldn't get ready. Click to try again.", {
        name: starterPoCopy(failed).name,
      });
}

/** Keeps the About you answers on the person's profile. Answers an error to show, or undefined. */
export async function saveAboutYou(po: StarterPo, name: string, interests: string): Promise<string | undefined> {
  return (await saveStarterAboutYou(name, interests, fetchWithStepUp))
    ? undefined
    : t(
        'webDashboard.onboarding.aboutFailed',
        "{name} couldn't save that just now. Your answers are still here, so you can try again.",
        { name: starterPoCopy(po).name },
      );
}

/**
 * Starts a ready-made Po: its profile, then its first session with Help mode on, which replaces
 * this page. Only a failure comes back, on the Po that could not start.
 */
export function useStartPo({ keepLayout = false }: { keepLayout?: boolean } = {}): {
  start: (po: StarterPo) => void;
  settingUpId?: string;
  failed?: { id: string; error: string };
} {
  const navigate = useNavigate();
  const [settingUpId, setSettingUpId] = useState<string | undefined>(undefined);
  const [failed, setFailed] = useState<{ id: string; error: string } | undefined>(undefined);
  const busy = useRef(false);
  const start = useCallback(
    (po: StarterPo): void => {
      if (busy.current) return;
      busy.current = true;
      setFailed(undefined);
      setSettingUpId(po.id);
      void (async () => {
        const failure = await (async () =>
          (await createPoProfile(po)) ??
          (await finishOnboarding({
            bundle: po,
            agent: po,
            draft: '',
            navigate,
            helpMode: true,
            keepLayout,
            onOpen: (sessionId) => rememberFirstSessionWelcome({ sessionId, poId: po.id, name: '', interests: '' }),
          })))().catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
        busy.current = false;
        setSettingUpId(undefined);
        if (failure !== undefined) setFailed({ id: po.id, error: failure });
      })();
    },
    [navigate, keepLayout],
  );
  return {
    start,
    ...(settingUpId === undefined ? {} : { settingUpId }),
    ...(failed === undefined ? {} : { failed }),
  };
}

/** The checklist's statuses, read on open and never stored, so they always match the host. */
export function useSetupStatus(): SetupStatus & { retryModels: () => void } {
  const [status, setStatus] = useState<SetupStatus>({ model: null, person: null });
  const [modelAttempt, setModelAttempt] = useState(0);
  const retryModels = useCallback(() => {
    setStatus((previous) => ({ ...previous, model: null }));
    setModelAttempt((value) => value + 1);
  }, []);
  useEffect(() => {
    let current = true;
    void listProviders().then((result) => {
      if (!current) return;
      const connected = 'providers' in result ? result.providers.find(isConnectedModel) : undefined;
      const model = !('providers' in result) ? 'unknown' : connected ? { provider: connected.name } : 'missing';
      setStatus((previous) => ({ ...previous, model }));
    });
    return () => {
      current = false;
    };
  }, [modelAttempt]);
  useEffect(() => {
    let current = true;
    void readPersonName(fetchWithStepUp).then((person) => {
      if (current) setStatus((previous) => ({ ...previous, person }));
    });
    return () => {
      current = false;
    };
  }, []);
  const tiersReady = useModelTiersReady();
  return { ...status, tiersReady, retryModels };
}
