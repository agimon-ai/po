import {
  ChevronDownIcon,
  Input,
  Popover,
  PopoverContent,
  PopoverFooter,
  PopoverTrigger,
  RadioGroup,
  RadioGroupItem,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsTitle,
  Button,
} from '@agimon-ai/po-web-components';
import { useState, type ReactNode } from 'react';

/**
 * Target design for one shared model choice in plugin settings. The row keeps
 * one compact trigger that always names the model in use; the choice itself
 * (a tier, or a custom model and thinking effort) lives in a popover so the
 * row never grows. A pure composition over shared primitives; no hooks,
 * stores or writes.
 */
const meta = { title: 'Settings/Model choice design', tags: ['style-system', 'mockup'] };
export default meta;

type TierName = 'fast' | 'standard' | 'strong';

/** What the config key holds: a tier name, or a pinned model and effort. Unset follows the default tier. */
type ModelChoice = { kind: 'tier'; tier: TierName } | { kind: 'custom'; model: string; thinking: string };

const CUSTOM = 'custom';

const TIERS: readonly { name: TierName; label: string; model: string; thinking: string; detail: string }[] = [
  { name: 'fast', label: 'Fast', model: 'gemini-helium', thinking: 'off', detail: 'Quick background work' },
  {
    name: 'standard',
    label: 'Standard',
    model: 'gemini-helium',
    thinking: 'medium',
    detail: 'Balanced quality and cost',
  },
  { name: 'strong', label: 'Strong', model: 'claude-opus-5-5', thinking: 'medium', detail: 'Hardest judgement calls' },
];

const MODELS: readonly { value: string; label: string; group: string }[] = [
  { value: 'vertex-gemini/gemini-helium', label: 'gemini-helium', group: 'Vertex Gemini' },
  { value: 'vertex-gemini/gemini-flash', label: 'gemini-flash', group: 'Vertex Gemini' },
  { value: 'vertex-anthropic/claude-opus-5-5', label: 'claude-opus-5-5', group: 'Vertex Anthropic' },
  { value: 'vertex-anthropic/claude-sonnet-5', label: 'claude-sonnet-5', group: 'Vertex Anthropic' },
];

const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

const tierOf = (name: TierName) => TIERS.find((tier) => tier.name === name) ?? TIERS[0];
const modelLabel = (value: string) => MODELS.find((model) => model.value === value)?.label ?? value;

/** One choice in the popover: a radio row with its label on the left and what it runs on the right. */
function ChoiceRow({
  value,
  title,
  meta,
  detail,
  joined = false,
}: {
  value: string;
  title: ReactNode;
  meta?: string;
  detail: string;
  /** The row continues into fields below it, so its bottom corners square off. */
  joined?: boolean;
}) {
  const id = `model-choice-${value}`;
  return (
    <label
      htmlFor={id}
      className={`flex w-full cursor-pointer items-start gap-3 rounded-md px-3 py-2 transition-colors hover:bg-po-deep has-[[data-state=checked]]:bg-po-tint-green ${joined ? 'rounded-b-none' : ''}`}
    >
      <RadioGroupItem id={id} value={value} className="mt-1" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline justify-between gap-3">
          <span className="text-base text-po-hi">{title}</span>
          {meta === undefined ? null : <span className="truncate font-mono text-sm text-po-dim">{meta}</span>}
        </span>
        <span className="text-sm text-po-dim">{detail}</span>
      </span>
    </label>
  );
}

interface ModelChoiceFieldProps {
  label: string;
  defaultTier: TierName;
  value: ModelChoice | undefined;
  onChange: (next: ModelChoice) => void;
  /** Opens the popover for a still screenshot. */
  open?: boolean;
}

/** The control: a trigger that names the model in use, and a popover holding the choice. */
function ModelChoiceField({ label, defaultTier, value, onChange, open }: ModelChoiceFieldProps) {
  const effective: ModelChoice = value ?? { kind: 'tier', tier: defaultTier };
  const tier = effective.kind === 'tier' ? tierOf(effective.tier) : undefined;
  const name = tier?.label ?? 'Custom';
  const runsOn =
    effective.kind === 'tier'
      ? `${tier?.model} · ${tier?.thinking}`
      : `${modelLabel(effective.model)} · ${effective.thinking}`;

  const pick = (next: string) => {
    if (next !== CUSTOM) return onChange({ kind: 'tier', tier: next as TierName });
    if (effective.kind === 'custom') return;
    // Custom starts from what the row runs on now, so switching changes nothing until a pick.
    const from = tier ?? TIERS[0];
    onChange({
      kind: 'custom',
      model: MODELS.find((model) => model.label === from.model)?.value ?? MODELS[0].value,
      thinking: from.thinking,
    });
  };

  return (
    <Popover defaultOpen={open}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${label}: ${name}, ${runsOn}`}
          className="flex h-8 w-full cursor-pointer items-center gap-2 rounded border border-po-border bg-po-deep px-2.5 text-left text-base outline-none transition-colors hover:border-po-green/50 focus-visible:ring-2 focus-visible:ring-po-green/70 sm:w-72"
        >
          <span className="shrink-0 text-po-hi">{name}</span>
          <span className="min-w-0 flex-1 truncate text-right font-mono text-sm text-po-dim">{runsOn}</span>
          <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-po-faint" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[22rem]">
        <RadioGroup
          aria-label={label}
          value={effective.kind === 'custom' ? CUSTOM : effective.tier}
          onValueChange={pick}
          className="gap-0.5 p-1.5"
        >
          {TIERS.map((option) => (
            <ChoiceRow
              key={option.name}
              value={option.name}
              title={
                <>
                  {option.label}
                  {option.name === defaultTier ? <span className="ml-2 text-sm text-po-dim">Default</span> : null}
                </>
              }
              meta={`${option.model} · ${option.thinking}`}
              detail={option.detail}
            />
          ))}
          <div className="mx-3 my-1 h-px bg-po-border-soft" />
          <ChoiceRow
            value={CUSTOM}
            title="Custom"
            detail="Pick a model and thinking effort for this setting"
            joined={effective.kind === 'custom'}
          />
          {effective.kind === 'custom' ? (
            <div className="grid grid-cols-[1fr_7rem] gap-x-2 gap-y-1 rounded-b-md bg-po-tint-green px-3 pb-3 pl-[2.6rem]">
              <span className="text-sm text-po-dim">Model</span>
              <span className="text-sm text-po-dim">Thinking</span>
              <Select value={effective.model} onValueChange={(model) => onChange({ ...effective, model })}>
                <SelectTrigger aria-label={`${label}: model`} className="h-8 w-full text-sm">
                  <SelectValue>{modelLabel(effective.model)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {[...new Set(MODELS.map((model) => model.group))].map((group) => (
                    <SelectGroup key={group}>
                      <SelectLabel>{group}</SelectLabel>
                      {MODELS.filter((model) => model.group === group).map((model) => (
                        <SelectItem key={model.value} value={model.value}>
                          {model.label}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ))}
                </SelectContent>
              </Select>
              <Select value={effective.thinking} onValueChange={(thinking) => onChange({ ...effective, thinking })}>
                <SelectTrigger aria-label={`${label}: thinking effort`} className="h-8 w-full text-sm">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {THINKING.map((level) => (
                    <SelectItem key={level} value={level}>
                      {level}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
        </RadioGroup>

        <PopoverFooter>
          <span>
            {effective.kind === 'custom' ? 'Pinned. Tier changes do not apply.' : 'Follows your tier settings.'}
          </span>
          <a href="#model-tiers" className="text-po-dim underline-offset-4 hover:text-po-text hover:underline">
            Edit tiers
          </a>
        </PopoverFooter>
      </PopoverContent>
    </Popover>
  );
}

/** A settings row laid out like a contributed field. */
function Row({
  label,
  detail,
  configKey,
  changed,
  status,
  children,
}: {
  label: string;
  detail: string;
  configKey: string;
  changed?: boolean;
  status?: ReactNode;
  children: ReactNode;
}) {
  return (
    <SettingsRow changed={changed} className="items-start">
      <SettingsRowText className="gap-1">
        <SettingsRowTitle className="flex min-h-6 flex-wrap items-center gap-x-2">
          <span>{label}</span>
          {status}
        </SettingsRowTitle>
        <SettingsRowDescription>{detail}</SettingsRowDescription>
        <code className="min-w-0 max-w-full break-all font-mono text-sm text-po-dim">{configKey}</code>
      </SettingsRowText>
      {children}
    </SettingsRow>
  );
}

const textInput = (label: string, value: string) => (
  <Input aria-label={label} value={value} readOnly className="w-full text-sm sm:w-72" />
);

/** The Autocompact page with model and thinking folded into one model choice. */
function AutocompactPage({ saved, open }: { saved?: ModelChoice; open?: boolean }) {
  const [value, setValue] = useState<ModelChoice | undefined>(saved);
  const setHere = value !== undefined;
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
            <Row
              label="Enabled"
              detail="Off leaves compaction to Pi. Unset is on."
              configKey="modes.autocompact.enabled"
            >
              <Select value="on">
                <SelectTrigger aria-label="Enabled" className="h-8 w-full text-sm sm:w-72">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="on">on</SelectItem>
                  <SelectItem value="off">off</SelectItem>
                </SelectContent>
              </Select>
            </Row>
            <Row
              label="Summarization model"
              detail="Model that writes the checkpoint summaries."
              configKey="modes.autocompact.model"
              changed={setHere}
              status={
                setHere ? (
                  <Button variant="ghost" size="xs" className="text-po-dim" onClick={() => setValue(undefined)}>
                    Reset
                  </Button>
                ) : null
              }
            >
              <ModelChoiceField
                label="Summarization model"
                defaultTier="fast"
                value={value}
                onChange={setValue}
                open={open}
              />
            </Row>
            <Row
              label="Assistant idle delay (minutes)"
              detail="How long an assistant stays idle before it can compact without waking."
              configKey="modes.autocompact.assistantIdleMinutes"
            >
              {textInput('Assistant idle delay', '3')}
            </Row>
            <Row
              label="Pass 1 threshold"
              detail="Fraction of the remaining context window at which the first pass fires."
              configKey="modes.autocompact.thresholds.pass1"
            >
              {textInput('Pass 1 threshold', '0.5')}
            </Row>
          </SettingsCard>
        </SettingsPage>
      </main>
    </div>
  );
}

/** Interactive: unset, so the default tier applies and the trigger names its model. */
export const Playground = { render: () => <AutocompactPage /> };

/** The popover open on the default tier. */
export const ChoiceOpen = { render: () => <AutocompactPage open /> };

/** A tier chosen at this scope: jade edge and Reset; the row stays one line. */
export const TierChosen = { render: () => <AutocompactPage saved={{ kind: 'tier', tier: 'strong' }} /> };

/** Custom open: model and thinking effort appear under the Custom choice, inside the popover. */
export const CustomOpen = {
  render: () => (
    <AutocompactPage open saved={{ kind: 'custom', model: 'vertex-anthropic/claude-sonnet-5', thinking: 'low' }} />
  ),
};

/** Custom closed: the trigger still says exactly what runs. */
export const CustomClosed = {
  render: () => (
    <AutocompactPage saved={{ kind: 'custom', model: 'vertex-anthropic/claude-sonnet-5', thinking: 'low' }} />
  ),
};
