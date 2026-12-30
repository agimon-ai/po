import { DEFAULT_TEMPLATE_ID, type NativeTemplateScreens } from '@agimon-ai/po-core/native';
import type { WebPluginMount } from '@agimon-ai/po-core/web';
import { nativePlugin as advancedNativePlugin } from '@agimon-ai/po-template-advanced/extensions/native';
import { nativePlugin as elegantNativePlugin } from '@agimon-ai/po-template-elegant/extensions/native';
import {
  bindBundledNativeTemplates,
  bundledNativeTemplate,
  nativeTemplateCatalog,
  resolveNativeTemplate,
  qualifyHostId,
  subscribeWebPluginRegistry,
  webPluginRegistryForHost,
  traceProfilerRender,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { Component, Profiler, useCallback, useSyncExternalStore, type ErrorInfo, type ReactNode } from 'react';

import { nativeLogger } from '../services/nativeLogger';

// The same default as the cockpit: Elegant ships inside the app, so both screens work before pairing
// and offline, and a package that offers its own `native.template` still wins. Advanced ships too, so
// choosing it works offline; DEFAULT_TEMPLATE_ID picks which of them draws when nothing is chosen.
bindBundledNativeTemplates([elegantNativePlugin, advancedNativePlugin]);

interface NativeTemplateChoice {
  id?: string;
  mount: WebPluginMount;
}

const HOST_DEFAULT: NativeTemplateChoice = { mount: { scope: 'host' } };

const workspaceOf = (mount: WebPluginMount) => (mount.scope === 'workspace' ? mount.workspaceId : undefined);
const sameChoice = (left: NativeTemplateChoice, right: NativeTemplateChoice) =>
  left.id === right.id &&
  left.mount.scope === right.mount.scope &&
  workspaceOf(left.mount) === workspaceOf(right.mount);

/** Template choices remain with their host, independently of arrival order. */
const choiceStore = new Store<{ hostId?: string; managed: boolean; choices: Record<string, NativeTemplateChoice> }>({
  managed: false,
  choices: {},
});

export function activateNativeTemplateHost(hostId: string | undefined): void {
  choiceStore.setState((state) =>
    state.managed && state.hostId === hostId ? state : { ...state, managed: true, hostId },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mountOf(value: unknown): WebPluginMount | undefined {
  if (!isRecord(value)) return undefined;
  if (value.scope === 'global') throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
  if (value.scope === 'host') return { scope: 'host' };
  if (value.scope === 'workspace' && typeof value.workspaceId === 'string')
    return { scope: 'workspace', workspaceId: value.workspaceId };
  return undefined;
}

/** Reads `nativeTemplate` from `/api/compositions`; anything malformed keeps the host default. */
export function setNativeTemplateChoice(value: unknown, hostId?: string): void {
  const parsed = isRecord(value) ? mountOf(value.mount) : undefined;
  const mount =
    parsed?.scope === 'workspace' && hostId !== undefined
      ? { ...parsed, workspaceId: qualifyHostId(hostId, parsed.workspaceId) }
      : parsed;
  const id = isRecord(value) && typeof value.id === 'string' ? value.id : undefined;
  const choice = mount === undefined ? HOST_DEFAULT : { ...(id === undefined ? {} : { id }), mount };
  // A compositions reload repeats the choice; an unchanged one must not re-render every template screen.
  choiceStore.setState((state) => {
    const previous = state.choices[hostId ?? ''];
    return previous !== undefined && sameChoice(previous, choice)
      ? state
      : { ...state, choices: { ...state.choices, [hostId ?? '']: choice } };
  });
}

/** The host whose template the app draws now; a choice re-read for it lands where the screens look. */
export function nativeTemplateHost(): string | undefined {
  return choiceStore.state.hostId;
}

/** The same host, as a hook: a page that reads that host's config follows a switch to another. */
export function useNativeTemplateHost(): string | undefined {
  return useStore(choiceStore, (state) => state.hostId);
}

/** Drop only the forgotten host, or reset the app's legacy default. */
export function resetNativeTemplateChoice(hostId?: string): void {
  choiceStore.setState((state) => {
    if (hostId === undefined) return { managed: false, choices: {} };
    const choices = { ...state.choices };
    delete choices[hostId];
    return { ...state, choices };
  });
}

/**
 * The phone's own copy of the default template's screen, for views no single host owns.
 * The snapshot is the component itself, a stable reference from the loaded bundle.
 */
export function bundledNativeTemplateScreen<Name extends keyof NativeTemplateScreens>(name: Name) {
  return bundledNativeTemplate(DEFAULT_TEMPLATE_ID)?.screens[name];
}

/**
 * The chosen template's screen for one host. `bundled` asks for the phone's own default instead, as a
 * list spanning several computers and any session opened from it do, so both screens stay one template.
 */
export function useNativeTemplateScreen<Name extends keyof NativeTemplateScreens>(
  name: Name,
  bundled = false,
  scopedHostId?: string,
): NativeTemplateScreens[Name] | undefined {
  // Only what this screen resolves from, so another host's choice never re-renders it.
  const { managed, hostId, choice } = useStore(
    choiceStore,
    (value) => {
      const host = scopedHostId ?? value.hostId;
      return { managed: value.managed, hostId: host, choice: value.choices[host ?? ''] ?? HOST_DEFAULT };
    },
    (left, right) => left.managed === right.managed && left.hostId === right.hostId && left.choice === right.choice,
  );
  const snapshot = useCallback(() => {
    // The host list belongs to the phone, never to a downloaded host template or registry.
    if (bundled || (name === 'sessions' && managed && hostId === undefined)) {
      return bundledNativeTemplateScreen(name);
    }
    if (managed && hostId === undefined) return undefined;
    const catalog =
      hostId === undefined
        ? nativeTemplateCatalog(choice.mount)
        : webPluginRegistryForHost(hostId).nativeTemplateCatalog(choice.mount);
    return resolveNativeTemplate(catalog.templates, choice.id)?.screens[name];
  }, [managed, hostId, choice, name, bundled]);
  return useSyncExternalStore(subscribeWebPluginRegistry, snapshot);
}

/** A template screen that throws is replaced by the built-in one, so a bad layout never blanks the app. */
export class NativeTemplateBoundary extends Component<
  { fallback: ReactNode; children: ReactNode; resetKey?: unknown },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    nativeLogger.error(
      'Native template screen failed:',
      error instanceof Error ? error.message : String(error),
      info.componentStack,
    );
  }

  componentDidUpdate(previous: Readonly<{ resetKey?: unknown }>): void {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  render(): ReactNode {
    if (this.state.failed) return this.props.fallback;
    // Template screens are plugin code, so React times them; it reports only in dev and profiling builds.
    return (
      <Profiler id="nativeTemplate" onRender={traceProfilerRender}>
        {this.props.children}
      </Profiler>
    );
  }
}
