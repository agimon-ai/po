import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-core/web', () => vi.importActual('../../../po-core/src/web/services/i18n/index.ts'));

import {
  OnboardingModelStep,
  type OnboardingModelPhase,
  type OnboardingProvider,
} from '../../src/web/features/onboarding/OnboardingSteps';

const anthropic: OnboardingProvider = { id: 'anthropic', name: 'Anthropic', note: '', signIn: true, apiKey: true };
const google: OnboardingProvider = { id: 'google', name: 'Google', note: '', signIn: false, apiKey: true };
const noop = (): void => undefined;

function render(
  provider: OnboardingProvider,
  phase: OnboardingModelPhase = { kind: 'choose' },
  useKey = false,
): string {
  return renderToStaticMarkup(
    createElement(OnboardingModelStep, {
      providers: [anthropic, google],
      selectedId: provider.id,
      useKey,
      keyValue: '',
      phase,
      busy: false,
      onSelect: noop,
      onUseKeyChange: noop,
      onKeyChange: noop,
      onConnect: noop,
      onCancel: noop,
      onSkip: noop,
    }),
  );
}

describe('OnboardingModelStep', () => {
  it('names the jade button after how the chosen provider connects', () => {
    expect(render(anthropic)).toContain('Sign in with Anthropic');
    expect(render(anthropic)).toContain('Use an API key instead');
    expect(render(anthropic)).not.toContain('onboarding-key');
    // A key-only provider has no sign-in to offer, so it asks for the key.
    expect(render(google)).toContain('Connect Google');
    expect(render(google)).toContain('onboarding-key');
    expect(render(google)).not.toContain('Use an API key instead');
    expect(render(anthropic, { kind: 'choose' }, true)).toContain('Connect Anthropic');
  });

  it('keeps a cancelled sign-in calm and marks only a real failure', () => {
    const unfinished = render(anthropic, { kind: 'unfinished' });
    expect(unfinished).toContain('nothing changed');
    expect(unfinished).not.toContain('role="alert"');
    const failed = render(anthropic, { kind: 'failed' });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('text-po-red');
  });

  it('waits on the browser with a way back to the sign-in page, and moves on without Continue', () => {
    const waiting = render(anthropic, { kind: 'waiting', signInUrl: 'https://example.com/sign-in' });
    expect(waiting).toContain('Waiting for you to finish signing in');
    expect(waiting).toContain('https://example.com/sign-in');
    expect(waiting).not.toContain('data-testid="onboarding-connect"');
    const connected = render(anthropic, { kind: 'connected' });
    expect(connected).toContain('Opening your first chat');
    expect(connected).not.toContain('data-testid="onboarding-connect"');
  });

  it('counts the step and offers Skip, except while a sign-in is running or done', () => {
    const choose = render(anthropic);
    expect(choose).toContain('Step 1 of 2');
    expect(choose).toContain('data-testid="onboarding-skip"');
    expect(render(anthropic, { kind: 'failed' })).toContain('data-testid="onboarding-skip"');
    expect(render(anthropic, { kind: 'waiting' })).not.toContain('data-testid="onboarding-skip"');
    expect(render(anthropic, { kind: 'connected' })).not.toContain('data-testid="onboarding-skip"');
  });
});
