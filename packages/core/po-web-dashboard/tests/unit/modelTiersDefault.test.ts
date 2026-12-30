import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import type { ModelTierName, ModelTiersView } from '../../src/types/settings';
import {
  ModelTiers,
  activeDefaultTier,
  hostHasDefaultTier,
  tierLead,
} from '../../src/web/features/settings/ModelTiers';

vi.mock('@agimon-ai/po-core/web', async () => ({
  ...(await vi.importActual<object>('@agimon-ai/po-core/web')),
  ...(await vi.importActual<object>('../../../po-core/src/web/services/i18n/index.ts')),
}));

const tiers: ModelTiersView = {
  fast: { models: ['anthropic/claude-haiku-5:low'] },
  standard: { models: ['anthropic/claude-sonnet-5', 'openai-codex/gpt-5.6-luna'] },
  strong: { models: [] },
};
const models = [
  { value: 'anthropic/claude-haiku-5', label: 'claude-haiku-5', group: 'Anthropic' },
  { value: 'anthropic/claude-sonnet-5', label: 'claude-sonnet-5', group: 'Anthropic' },
  { value: 'openai-codex/gpt-5.6-luna', label: 'gpt-5.6-luna', group: 'OpenAI Codex' },
];

function render(defaultTier: ModelTierName | null, defaultModel: string | null = null) {
  return renderToStaticMarkup(
    createElement(ModelTiers, {
      models,
      tiers,
      defaultModel,
      defaultTier,
      health: [],
      now: 0,
      onChange: () => undefined,
      onDefaultChange: () => undefined,
      onTryAgain: () => undefined,
    }),
  );
}

function toggle(markup: string, tier: string) {
  const match = markup.match(new RegExp(`<button[^>]*data-testid="model-tier-${tier}-default"[^>]*>`));
  return match?.[0] ?? '';
}

describe('model tier default toggle', () => {
  it('keeps a saved default tier only while it has models', () => {
    expect(tierLead(tiers, 'fast')).toBe('anthropic/claude-haiku-5');
    expect(tierLead(tiers, 'strong')).toBeUndefined();
    expect(activeDefaultTier(tiers, 'fast')).toBe('fast');
    expect(activeDefaultTier(tiers, 'strong')).toBeUndefined();
    expect(activeDefaultTier(tiers, null)).toBeUndefined();
    expect(activeDefaultTier(undefined, 'fast')).toBeUndefined();
  });

  it('turns on only the default tier and disables an empty tier', () => {
    const markup = render('standard', 'openai-codex/gpt-5.6-luna');
    expect(toggle(markup, 'standard')).toContain('aria-checked="true"');
    expect(toggle(markup, 'fast')).toContain('aria-checked="false"');
    expect(toggle(markup, 'strong')).toContain('disabled');
    expect(markup).toContain('starts on Anthropic · claude-sonnet-5');
    expect(markup).not.toContain('data-testid="model-tier-default-outside"');
  });

  it('explains the default model new sessions use when no tier is the default', () => {
    const markup = render(null, 'openai-codex/gpt-5.6-luna');
    expect(markup).toContain('data-testid="model-tier-default-outside"');
    expect(markup).toContain('OpenAI Codex · gpt-5.6-luna');
    for (const tier of ['fast', 'standard', 'strong']) expect(toggle(markup, tier)).toContain('aria-checked="false"');
  });

  it('falls back to the default model note when the saved tier is empty', () => {
    const markup = render('strong', 'openai-codex/gpt-5.6-luna');
    expect(markup).toContain('data-testid="model-tier-default-outside"');
    for (const tier of ['fast', 'standard', 'strong']) expect(toggle(markup, tier)).toContain('aria-checked="false"');
  });
});

describe('default tier support on the host', () => {
  it('hides the switch only when the host has no default-tier route', () => {
    expect(hostHasDefaultTier({ ok: true })).toBe(true);
    expect(hostHasDefaultTier({ ok: false, status: 404 })).toBe(false);
    expect(hostHasDefaultTier({ ok: false, status: 500 })).toBe(true);
    expect(hostHasDefaultTier({ ok: false })).toBe(true);
  });

  it('renders no default switch without a change handler', () => {
    const markup = renderToStaticMarkup(
      createElement(ModelTiers, {
        models,
        tiers,
        defaultTier: null,
        health: [],
        now: 0,
        onChange: () => undefined,
        onTryAgain: () => undefined,
      }),
    );
    expect(markup).not.toContain('-default"');
  });
});
