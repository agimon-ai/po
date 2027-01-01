import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import type { LoginFlowSnapshot } from '../../src/types/auth';
import { OnboardingModelStep } from '../../src/web/features/onboarding/OnboardingSteps';
import { setDefaultHostId } from '../../src/web/lib/hostIdentity';
import { onboardingLogin } from '../../src/web/lib/onboardingLogin';

afterEach(() => {
  setDefaultHostId(undefined);
  vi.unstubAllGlobals();
});

it('stores only an active OAuth id, isolated by host, and clears terminal and key flows', () => {
  const values = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  const flow: LoginFlowSnapshot = {
    id: '7a675cbb-3880-49c8-8b9e-cd55fa854bb2',
    type: 'oauth',
    status: 'running',
    providerId: 'a',
    providerName: 'Example',
    events: [],
  };
  onboardingLogin(flow);
  expect([...values.values()]).toEqual([flow.id]);
  setDefaultHostId('another');
  expect(onboardingLogin()).toBeNull();
  setDefaultHostId(undefined);
  expect(onboardingLogin()).toBe(flow.id);
  onboardingLogin({ ...flow, id: flow.id + '?token=secret' });
  expect(values.size).toBe(0);
  values.set('po.onboarding.oauth.local', 'not-a-flow');
  expect(onboardingLogin()).toBeNull();
  onboardingLogin(flow);
  onboardingLogin({ ...flow, status: 'succeeded' });
  expect(values.size).toBe(0);
  onboardingLogin({ ...flow, type: 'api_key' });
  expect(values.size).toBe(0);
});

it.each([false, true])('does not promise local storage on Cloud (key: %s)', (apiKey) => {
  const noop = () => undefined;
  const render = () =>
    renderToStaticMarkup(
      createElement(OnboardingModelStep, {
        providers: [{ id: 'example', name: 'Example', note: 'Example provider', apiKey, signIn: !apiKey }],
        selectedId: 'example',
        useKey: apiKey,
        keyValue: '',
        phase: { kind: 'choose' },
        busy: false,
        onSelect: noop,
        onUseKeyChange: noop,
        onKeyChange: noop,
        onConnect: noop,
        onCancel: noop,
      }),
    );
  expect(render()).toContain('stays on this computer');
  vi.stubGlobal('document', {
    querySelector: (selector: string) =>
      selector === 'meta[name="po-team"]' ? { getAttribute: () => '/organization' } : null,
  });
  expect(render()).toContain('Po Cloud');
  expect(render()).not.toContain('this computer');
});
