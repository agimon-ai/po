import { useState } from 'react';

import type { ReviewModelChoiceOption, ReviewModelTierSummaries } from '../../_lib/modelTiers';
import type { StoryControls } from './storySettings';

const messages = {
  Checking: 'Checking which models can receive images…',
  PreviewError: 'Could not check destinations. Your draft is still here. Try again before saving.',
  Conflict: 'Destinations changed before you saved. Nothing was sent. Confirm the new destination below.',
  NeedsConfirmation: 'Reviews paused. Automatic now selects a different model. Confirm before sending more frames.',
  Unsupported: 'Static frames only. Interaction review is unavailable because Chromium is missing on this computer.',
  Unavailable: 'GPT-4o disconnected. Replace it or turn off Story review.',
  NoModels: 'No connected model accepts images. Connect a vision model in Providers, then check again.',
  Saving: 'Saving changes…',
  SaveError: 'Could not save. Your previous settings still apply. Try saving again.',
  ResetInherited:
    'Defaults restored in this draft: off, Once per changed component, Automatic. Save to clear overrides.',
  Disabled: 'Off. No story frames leave this computer for review.',
  StepUp: 'Verify your identity to change reviews on Studio Mac. Nothing has been saved yet.',
};
const gates = {
  ChooseComputer: ['Choose a computer', 'Review settings apply to one computer at a time.', 'Studio Mac', 'Travel Mac'],
  Reconnect: [
    'Studio Mac is offline',
    'Reconnect to refresh destinations before saving. Your draft is on this phone.',
    'Reconnect',
  ],
  LoadError: [
    'Could not load reviews',
    'Check the connection to Studio Mac. Your settings have not changed.',
    'Try again',
  ],
  Loading: ['Loading reviews…', 'Checking settings on Studio Mac.'],
};
export type Scene =
  | keyof typeof messages
  | keyof typeof gates
  | 'Playground'
  | 'Enabled'
  | 'Automatic'
  | 'TierSelected'
  | 'PickerOpen'
  | 'ReadOnly'
  | 'NoWorkspaces';

const primary = 'openai/gpt-5';
const alternate = 'anthropic/claude-sonnet-4-5';
const unavailable = 'openai/gpt-4o';

const fixtureModels: readonly ReviewModelChoiceOption[] = [
  { value: primary, label: 'GPT-5', group: 'OpenAI' },
  { value: 'openai/gpt-5-mini', label: 'GPT-5 mini', group: 'OpenAI' },
  { value: alternate, label: 'Claude Sonnet 4.5', group: 'Anthropic' },
  { value: 'google/gemini-2.5-pro', label: 'Gemini 2.5 Pro', group: 'Google' },
];

const fixtureTiers: ReviewModelTierSummaries = {
  fast: { model: 'openai/gpt-5-mini', models: ['openai/gpt-5-mini'], thinking: 'low' },
  standard: { model: alternate, models: [alternate, primary], thinking: 'medium' },
  strong: { model: primary, models: [primary, alternate], thinking: 'high' },
};

export const workspaces = ['atlas-storefront', 'checkout-ios'];
export const workspaceDetails = 'On · On demand · Host settings';
export const workspaceChain = 'OpenAI · GPT-5';

// Local story interactions only. No settings, authentication or provider requests.
export function useReviewDraft(initial: Scene): StoryControls {
  const [scene, show] = useState<Scene>(initial);
  const [computer, setComputer] = useState('Studio Mac');
  const [enabled, toggle] = useState(!['Disabled', 'ResetInherited'].includes(initial));
  const [trigger, select] = useState(['Enabled', 'ReadOnly'].includes(initial) ? 1 : 0);
  const [reviewer, setReviewerState] = useState<string | null>(() => {
    if (initial === 'Unavailable') return unavailable;
    if (initial === 'TierSelected') return 'standard';
    if (['Disabled', 'ResetInherited', 'NoModels', 'Automatic', 'NeedsConfirmation', 'Conflict'].includes(initial))
      return null;
    return primary;
  });
  const [readOnly, setReadOnly] = useState(initial === 'ReadOnly' || initial === 'NoWorkspaces');
  const busy = scene === 'Saving' || scene === 'Checking';
  const saved = scene === 'Enabled' || scene === 'Disabled';
  const offline = reviewer === unavailable;
  const missing = scene === 'NoModels';
  const blocked = enabled && (missing || offline || scene === 'PreviewError' || busy);
  const automatic = ['Conflict', 'NeedsConfirmation'].includes(initial) ? alternate : primary;
  const destinations =
    reviewer === null
      ? [automatic]
      : reviewer === 'fast'
        ? ['openai/gpt-5-mini']
        : reviewer === 'standard'
          ? [alternate, primary]
          : reviewer === 'strong'
            ? [primary, alternate]
            : [reviewer];
  function edit() {
    show(missing || scene === 'Unsupported' || scene === 'StepUp' ? scene : 'Playground');
  }
  const gate = gates[scene as keyof typeof gates];
  const [inherited, setInherited] = useState(initial === 'ResetInherited' || initial === 'Disabled');
  const message = messages[scene as keyof typeof messages] ?? (offline ? messages.Unavailable : undefined);
  return {
    rows:
      scene === 'NoWorkspaces'
        ? []
        : workspaces.map((name) => ({ name, details: workspaceDetails, chain: workspaceChain })),
    showWorkspaces: () => setReadOnly(true),
    previewError: scene === 'PreviewError',
    gate,
    message,
    enabled,
    trigger,
    reviewer,
    tiers: missing ? {} : fixtureTiers,
    models: missing ? [] : fixtureModels,
    initiallyOpen: initial === 'PickerOpen',
    readOnly,
    busy,
    saved,
    blocked,
    missing,
    scope: readOnly ? 'atlas-storefront · Read-only' : 'This computer · ' + computer,
    inherited,
    offline,
    disclosure:
      enabled && !blocked
        ? 'Story frames and guidelines will be sent to: ' + destinations.join(' → ') + '.'
        : undefined,
    action:
      scene === 'StepUp'
        ? 'Verify identity'
        : scene === 'Conflict' || scene === 'NeedsConfirmation'
          ? 'Confirm destinations'
          : enabled
            ? 'Save and enable'
            : 'Save changes',
    proceed: (label: string) => {
      if (readOnly) return setReadOnly(false);
      if (scene === 'ChooseComputer') setComputer(label);
      show('Playground');
    },
    setReviewer: (model: string | null) => {
      setInherited(false);
      setReviewerState(model);
      edit();
    },
    setEnabled: (value: boolean) => {
      toggle(value);
      edit();
    },
    setTrigger: (value: number) => {
      setInherited(false);
      select(value);
      edit();
    },
    reset: () => {
      setInherited(true);
      toggle(false);
      select(0);
      setReviewerState(null);
      show('ResetInherited');
    },
    save: () => show(enabled ? 'Enabled' : 'Disabled'),
  };
}
