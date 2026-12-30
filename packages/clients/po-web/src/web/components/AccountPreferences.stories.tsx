import { currentLocale, setLocale } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { StoryFrame } from '@agimon-ai/po-web-dashboard/testing';
import { Effect } from 'effect';
import { useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react';

import type { CloudAccountStatus, PoDesktopCloud } from '../../types/cloud';
import { initShellContext, resetShellContext } from '../lib/shellContext';
import { AccountPreferences } from './TemplateHost';

const meta = { title: 'Web/Components/AccountPreferences', tags: ['style-system'] };
export default meta;

const example = 'person:\n  name: Alex\nvoice:\n  language: en\nmodes: [plan, code]\n';
type State =
  | 'empty'
  | 'editing'
  | 'saving'
  | 'saved'
  | 'conflict'
  | 'validation'
  | 'readOnly'
  | 'loading'
  | 'loadError';

/** The production account editor with an isolated, story-only issuer transport. No real request is sent. */
function AccountPreferencesStory({ state = 'empty' }: { state?: State }) {
  const node = useRef<HTMLDivElement>(null);
  const account = useMemo<CloudAccountStatus>(
    () => ({ signedIn: true, issuer: window.location.origin, org: 'story-org', email: 'alex@example.com' }),
    [],
  );
  const dark = window.innerWidth < 640;
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  useLayoutEffect(() => {
    const original = window.fetch;
    const locale = currentLocale();
    setLocale('en');
    const cloud: PoDesktopCloud = {
      status: async () => account,
      signIn: async () => ({ code: 'story', url: '#' }),
      openSignIn: async () => {},
      waitForSignIn: async () => account,
      cancelSignIn: async () => {},
      signOut: async () => ({ signedIn: false }),
    };
    initShellContext({ platform: state === 'readOnly' ? 'desktop' : 'self-host', cloud });
    window.fetch = async (input, init) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
        window.location.origin,
      );
      if (url.pathname !== '/api/account/settings') throw new Error('Unexpected runtime story request');
      const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
      if (method === 'PUT') {
        if (state === 'saving') return Effect.runPromise(Effect.never);
        if (state === 'conflict') return Response.json({ error: 'Settings changed' }, { status: 409 });
        if (state === 'validation') return Response.json({ error: 'Invalid values: voice.language' }, { status: 400 });
        return Response.json({ hash: 'saved-hash', updatedAt: 1 });
      }
      if (state === 'loading') return Effect.runPromise(Effect.never);
      if (state === 'loadError') return Response.json({ error: 'Unavailable' }, { status: 503 });
      return Response.json({
        yaml: state === 'empty' ? '' : state === 'readOnly' ? example : '# baseline\n',
        hash: 'initial-hash',
        memberId: 'story-member',
      });
    };
    return () => {
      window.fetch = original;
      resetShellContext();
      setLocale(locale);
    };
  }, [state, account]);
  useEffect(() => {
    if (['empty', 'readOnly', 'loading', 'loadError'].includes(state)) return;
    let cancelled = false;
    const timer = setInterval(() => {
      const input = node.current?.querySelector('textarea');
      if (!input || cancelled) return;
      clearInterval(timer);
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
        input,
        state === 'validation' ? 'voice:\n  language: 42\n' : example,
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
      if (state !== 'editing')
        setTimeout(() => {
          if (!cancelled)
            [...(node.current?.querySelectorAll('button') ?? [])]
              .find((button) => button.textContent === 'Save preferences')
              ?.click();
        }, 20);
    }, 20);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [state]);
  return (
    <div
      className="min-h-screen w-screen bg-po-bg p-6 font-sans text-base text-po-text"
      style={
        theme ? ({ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties) : undefined
      }
    >
      <StoryFrame className="mx-auto max-w-3xl">
        <div ref={node}>
          <AccountPreferences account={account} editable={state !== 'readOnly'} />
        </div>
      </StoryFrame>
    </div>
  );
}

export const Playground = { render: () => <AccountPreferencesStory /> };
export const Empty = { render: () => <AccountPreferencesStory /> };
export const Editing = { render: () => <AccountPreferencesStory state="editing" /> };
export const Saving = { render: () => <AccountPreferencesStory state="saving" /> };
export const Saved = { render: () => <AccountPreferencesStory state="saved" /> };
export const Conflict = { render: () => <AccountPreferencesStory state="conflict" /> };
export const ValidationError = { render: () => <AccountPreferencesStory state="validation" /> };
export const ReadOnlyDesktop = { render: () => <AccountPreferencesStory state="readOnly" /> };
export const Loading = { render: () => <AccountPreferencesStory state="loading" /> };
export const LoadError = { render: () => <AccountPreferencesStory state="loadError" /> };
