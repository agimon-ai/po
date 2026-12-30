import { SensitiveInputError, type SensitiveInputPolicy } from '@agimon-ai/po-browse-tool';
import { PROFILE_SOCIAL_BROWSER_ORIGINS } from '@agimon-ai/po-config/profiles';

import { MANAGED_BROWSER_NAME } from '../../constants/browse';
import type {
  EnvironmentBindingView,
  ProfileBrowser,
  ProfileBrowserView,
  ProfileRuntimeView,
  ProfileSelectionView,
} from './type';
export function managedProfile(name: unknown): boolean {
  return typeof name === 'string' && name.split(/[\\/]/u).some((part) => MANAGED_BROWSER_NAME.test(part.trim()));
}

function effectiveBrowser(snapshot: ProfileSelectionView) {
  return snapshot.browser ?? snapshot.integration?.browser;
}

function selectionSignal(snapshot: ProfileSelectionView) {
  return snapshot.browserSignal ? AbortSignal.any([snapshot.signal, snapshot.browserSignal]) : snapshot.signal;
}

const REDACTED = '[redacted]';

/**
 * Turns the session's profile binding into launch defaults, a sensitive-input policy and output
 * redaction. `runtime` is read on every call, so a profile selected later still applies.
 */
export function createProfileBrowser(
  runtime: () => ProfileRuntimeView | undefined,
  invalidate?: () => void,
  environment?: () => EnvironmentBindingView | undefined,
): ProfileBrowser {
  const resolved = new Set<string>();
  let typed = false;
  const selection = () => {
    const profile = runtime();
    const snapshot = profile?.readSelection();
    const env = environment?.();
    const selected = snapshot && selectionSignal(snapshot);
    const combinedSignal = selected && env ? AbortSignal.any([selected, env.signal]) : (selected ?? env?.signal);
    return {
      signal: combinedSignal,
      ...(env
        ? {
            environmentId: env.environmentId,
            environmentGeneration: env.generation,
          }
        : {}),
      current: () => {
        if (profile !== runtime()) return false;
        if (combinedSignal?.aborted) return false;
        if (snapshot?.generation !== profile?.readSelection().generation) return false;
        if (env) {
          if (env.signal.aborted || !env.current()) return false;
          const latestEnv = environment?.();
          if (!latestEnv || latestEnv.environmentId !== env.environmentId || latestEnv.generation !== env.generation)
            return false;
        } else if (environment?.() !== undefined) {
          return false;
        }
        return true;
      },
    };
  };
  const revoked = () => invalidate?.();
  let pages: ReturnType<typeof selection> | undefined;
  const resources = () =>
    Object.entries(runtime()?.readBrowserResources?.() ?? {})
      .filter(([name, binding]) => binding.mode === 'extension' && binding.profileName === 'po-shared-' + name)
      .map(([name]) => name);
  const remember = (value: string) => {
    if (!value) return;
    for (const form of encodedForms(value)) resolved.add(form);
  };
  return {
    resources,
    selection,
    // Proxy credentials never reach the page, so only a typed secret locks raw page access.
    get locked() {
      return typed;
    },
    get stale() {
      return pages !== undefined && !pages.current();
    },
    opened() {
      pages?.signal?.removeEventListener('abort', revoked);
      pages = selection();
      if (invalidate) {
        if (pages.signal?.aborted) revoked();
        else pages.signal?.addEventListener('abort', revoked, { once: true });
      }
    },
    // The typed secret lived only in the pages just closed; redaction of resolved values stays.
    released() {
      pages?.signal?.removeEventListener('abort', revoked);
      pages = undefined;
      typed = false;
    },
    policy(signal, operationSignal): SensitiveInputPolicy | undefined {
      const profile = runtime();
      const current = profile?.readSelection();

      if (!profile || !current) return undefined;
      const browser = effectiveBrowser(current);
      const env = current.env ?? {};
      const configuredOrigins = current.credentialOrigins ??
        browser?.allowedOrigins ?? [
          ...new Set(
            Object.values(current.secrets ?? {}).flatMap((secret) =>
              secret.purposes.includes('browser') ? secret.allowedOrigins : [],
            ),
          ),
        ];
      return {
        allowedOrigins: [...new Set([...configuredOrigins, ...PROFILE_SOCIAL_BROWSER_ORIGINS])],
        generation: current.generation,
        currentGeneration: () => profile.readSelection().generation,
        signal: AbortSignal.any([selectionSignal(current), signal]),
        resolveSecret: (name, origin, secretSignal) => {
          if (current.credentialOrigins && !operationSignal)
            return Promise.reject(new SensitiveInputError({ message: 'Sensitive input operation is unavailable' }));
          return profile.resolveSecret(name, {
            origin,
            signal: secretSignal,
            ...(current.credentialOrigins ? { operationSignal } : {}),
          });
        },
        readEnv: (name) => (Object.hasOwn(env, name) ? env[name] : undefined),
        onResolved: (value) => {
          typed = true;
          remember(value);
        },
      };
    },
    async launchInput(input, signal) {
      const profile = runtime();
      if (input.strictChromeForTesting !== undefined || managedProfile(input.profileName))
        throw new Error('Use an authorized browser resource.');
      if (input.resource !== undefined) {
        if (typeof input.resource !== 'string' || !resources().includes(input.resource))
          throw new Error('Browser resource not authorized.');
        if (
          (input.mode !== undefined && input.mode !== 'extension') ||
          Object.keys(input).some((key) => !['resource', 'mode', 'url'].includes(key))
        )
          throw new Error('Browser resource conflicts with launch options. Give only resource and url.');
        return {
          mode: 'extension',
          strictChromeForTesting: true,
          profileName: 'po-shared-' + input.resource,
          ...(input.url === undefined ? {} : { url: input.url }),
        };
      }
      if (!profile) return input;
      signal.throwIfAborted();
      const base = profile.readSelection();
      if (profile.ensureEnriched) await profile.ensureEnriched({ reason: 'browser-launch', signal });
      signal.throwIfAborted();
      base.signal.throwIfAborted();
      const snapshot = profile.readSelection();
      if ((profile.ensureEnriched && profile !== runtime()) || base.generation !== snapshot.generation)
        throw new Error('Session profile changed during browser launch');
      const lifetime = selectionSignal(snapshot);
      lifetime.throwIfAborted();
      const browser = effectiveBrowser(snapshot);
      if (managedProfile(browser?.profileName)) throw new Error('Use an authorized browser resource.');
      if (!browser) return input;
      const next: Record<string, unknown> = {
        ...input,
        profileName: bound(input.profileName, browser.profileName, 'profileName'),
        headless: bound(input.headless, false, 'headless'),
      };
      if (browser.mode !== undefined) next.mode = bound(input.mode, browser.mode, 'mode');
      if (browser.geoip !== undefined) next.geoip = bound(input.geoip, browser.geoip, 'geoip');
      if (input.humanize === undefined && browser.humanize !== undefined) next.humanize = browser.humanize;
      if (browser.timezone !== undefined) next.timezone = bound(input.timezone, browser.timezone, 'timezone');
      if (browser.locale !== undefined) next.locale = bound(input.locale, browser.locale, 'locale');
      if (browser.fingerprint !== undefined) {
        if (input.fingerprint !== undefined)
          throw new Error('browser.launch fingerprint is set by the session profile');
        next.fingerprint = { ...browser.fingerprint };
      }
      if (browser.proxySecret !== undefined) {
        if (input.proxy !== undefined) throw new Error('browser.launch proxy is set by the session profile');
        const proxySignal = AbortSignal.any([signal, lifetime]);
        const secret = await profile.resolveProxySecret(proxySignal);
        proxySignal.throwIfAborted();
        next.proxy = proxyConfig(secret, remember);
      }
      return next;
    },
    redact(text) {
      let redacted = text;
      // Longest first, so a value never leaves part of a longer encoded form behind.
      for (const value of [...resolved].sort((left, right) => right.length - left.length))
        redacted = redacted.split(value).join(REDACTED);
      return redacted;
    },
  };
}

/** A value as it appears raw, in a URL or form body, inside JSON text, and as base64. */
function encodedForms(value: string): string[] {
  const uri = encodeURIComponent(value);
  const forms = [value, uri, uri.replace(/%20/gu, '+'), JSON.stringify(value).slice(1, -1)];
  const bytes = new TextEncoder().encode(value);
  forms.push(btoa(String.fromCharCode(...bytes)));
  return forms;
}

function bound<T extends string | boolean>(
  requested: unknown,
  value: T,
  key: keyof ProfileBrowserView | 'headless',
): T {
  if (requested !== undefined && requested !== value) {
    // Names the bound value (never a secret) so the agent drops the option instead of guessing another.
    throw new Error(
      `browser.launch ${key} conflicts with the session profile, which sets ${JSON.stringify(value)}: leave ${key} out`,
    );
  }
  return value;
}

/** A proxy secret is a proxy URL; its credentials become Playwright proxy fields. */
function proxyConfig(secret: string, remember: (value: string) => void): Record<string, string> {
  remember(secret);
  let url: URL;
  try {
    url = new URL(secret);
  } catch {
    throw new SensitiveInputError({ message: 'Profile proxy secret is not a proxy URL' });
  }
  const username = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  remember(url.password);
  remember(password);
  return {
    server: `${url.protocol}//${url.host}`,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}
