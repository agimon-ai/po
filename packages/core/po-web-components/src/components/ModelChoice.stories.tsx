import { useState } from 'react';

import { Button } from './Button.tsx';
import { Input } from './Input.tsx';
import {
  ModelChoice,
  type ModelChoiceChange,
  type ModelChoiceModelOption,
  type ModelChoiceTiers,
} from './ModelChoice.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './Select.tsx';
import {
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsTitle,
} from './Settings.tsx';

const meta = {
  title: 'Components/ModelChoice',
  component: ModelChoice,
  tags: ['style-system'],
};

export default meta;

const TIERS: ModelChoiceTiers = {
  fast: { model: 'vertex-gemini/gemini-helium', thinking: 'off' },
  standard: { model: 'vertex-gemini/gemini-helium', thinking: 'medium' },
  strong: { model: 'vertex-anthropic/claude-opus-5-5', thinking: 'medium' },
};

const MODELS: readonly ModelChoiceModelOption[] = [
  { value: 'vertex-gemini/gemini-helium', label: 'gemini-helium', group: 'Vertex Gemini' },
  { value: 'vertex-gemini/gemini-flash', label: 'gemini-flash', group: 'Vertex Gemini' },
  { value: 'vertex-anthropic/claude-opus-5-5', label: 'claude-opus-5-5', group: 'Vertex Anthropic' },
  { value: 'vertex-anthropic/claude-sonnet-5', label: 'claude-sonnet-5', group: 'Vertex Anthropic' },
];

function AutocompactFrame({
  initialValue,
  initialThinking,
  defaultTier = 'fast',
  inheritLabel,
  open,
  hasThinking = true,
}: {
  initialValue?: string;
  initialThinking?: string;
  defaultTier?: 'fast' | 'standard' | 'strong';
  inheritLabel?: string;
  open?: boolean;
  hasThinking?: boolean;
}) {
  const [choice, setChoice] = useState<ModelChoiceChange>({
    model: initialValue ?? null,
    thinking: initialThinking ?? null,
  });
  const setHere = choice.model !== null;

  return (
    <div className="min-h-screen bg-po-bg p-6 font-sans text-po-text">
      <main className="mx-auto max-w-3xl">
        <SettingsPage>
          <SettingsHeader>
            <SettingsTitle>Autocompact</SettingsTitle>
            <SettingsDescription>
              The model that writes checkpoint summaries, and when each compaction pass fires
            </SettingsDescription>
          </SettingsHeader>
          <SettingsCard>
            <SettingsRow className="items-start">
              <SettingsRowText className="gap-1">
                <SettingsRowTitle className="flex min-h-6 flex-wrap items-center gap-x-2">
                  <span>Enabled</span>
                </SettingsRowTitle>
                <SettingsRowDescription>Off leaves compaction to Pi. Unset is on.</SettingsRowDescription>
                <code className="min-w-0 max-w-full break-all font-mono text-sm text-po-dim">
                  modes.autocompact.enabled
                </code>
              </SettingsRowText>
              <Select value="on">
                <SelectTrigger aria-label="Enabled" className="h-8 w-full text-sm sm:w-72">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="on">on</SelectItem>
                  <SelectItem value="off">off</SelectItem>
                </SelectContent>
              </Select>
            </SettingsRow>
            <SettingsRow changed={setHere} className="items-start">
              <SettingsRowText className="gap-1">
                <SettingsRowTitle className="flex min-h-6 flex-wrap items-center gap-x-2">
                  <span>Summarization model</span>
                  {setHere ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      className="text-po-dim"
                      onClick={() => setChoice({ model: null, thinking: null })}
                    >
                      Reset
                    </Button>
                  ) : null}
                </SettingsRowTitle>
                <SettingsRowDescription>Model that writes the checkpoint summaries.</SettingsRowDescription>
                <code className="min-w-0 max-w-full break-all font-mono text-sm text-po-dim">
                  modes.autocompact.model
                </code>
              </SettingsRowText>
              <ModelChoice
                label="Summarization model"
                value={choice.model}
                thinking={choice.thinking}
                tiers={TIERS}
                models={MODELS}
                defaultTier={inheritLabel ? undefined : defaultTier}
                inheritLabel={inheritLabel}
                hasThinking={hasThinking}
                overridden={setHere}
                onChange={setChoice}
                onEditTiers={() => undefined}
                defaultOpen={open}
              />
            </SettingsRow>
            <SettingsRow className="items-start">
              <SettingsRowText className="gap-1">
                <SettingsRowTitle className="flex min-h-6 flex-wrap items-center gap-x-2">
                  <span>Assistant idle delay (minutes)</span>
                </SettingsRowTitle>
                <SettingsRowDescription>
                  How long an assistant stays idle before it can compact without waking.
                </SettingsRowDescription>
                <code className="min-w-0 max-w-full break-all font-mono text-sm text-po-dim">
                  modes.autocompact.assistantIdleMinutes
                </code>
              </SettingsRowText>
              <Input aria-label="Assistant idle delay" value="3" readOnly className="w-full text-sm sm:w-72" />
            </SettingsRow>
            <SettingsRow className="items-start">
              <SettingsRowText className="gap-1">
                <SettingsRowTitle className="flex min-h-6 flex-wrap items-center gap-x-2">
                  <span>Pass 1 threshold</span>
                </SettingsRowTitle>
                <SettingsRowDescription>
                  Fraction of the remaining context window at which the first pass fires.
                </SettingsRowDescription>
                <code className="min-w-0 max-w-full break-all font-mono text-sm text-po-dim">
                  modes.autocompact.thresholds.pass1
                </code>
              </SettingsRowText>
              <Input aria-label="Pass 1 threshold" value="0.5" readOnly className="w-full text-sm sm:w-72" />
            </SettingsRow>
          </SettingsCard>
        </SettingsPage>
      </main>
    </div>
  );
}

/** Interactive: unset, so the default tier applies and the trigger names its model. */
export const Playground = { render: () => <AutocompactFrame /> };

/** The popover open on the default tier. */
export const ChoiceOpen = { render: () => <AutocompactFrame open /> };

/** A tier chosen at this scope: jade edge and Reset; the row stays one line. */
export const TierChosen = { render: () => <AutocompactFrame initialValue="strong" /> };

/** Custom open: model and thinking effort appear under the Custom choice, inside the popover. */
export const CustomOpen = {
  render: () => <AutocompactFrame open initialValue="vertex-anthropic/claude-sonnet-5" initialThinking="low" />,
};

/** Custom closed: the trigger still says exactly what runs. */
export const CustomClosed = {
  render: () => <AutocompactFrame initialValue="vertex-anthropic/claude-sonnet-5" initialThinking="low" />,
};

/** Unset with no default tier: the trigger names what it inherits from, and no tier is checked. */
export const Inherit = {
  render: () => <AutocompactFrame open inheritLabel="Team's choice" />,
};
