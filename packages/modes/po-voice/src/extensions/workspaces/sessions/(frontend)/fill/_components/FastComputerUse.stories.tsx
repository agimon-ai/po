import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsCard,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
} from '@agimon-ai/po-web-components';
import { useState, type CSSProperties, type ReactNode } from 'react';

import { FastComputerUseView, type FastComputerUseState } from './FastComputerUse';
import { VoiceActivityCard } from './VoiceActivityCard';

/** Fast computer use takes the place of Screen vision and shares the ordinary computer access. */
function FastComputerUse({ initial = 'off' }: { initial?: FastComputerUseState }) {
  const [state, setState] = useState(initial);
  return (
    <FastComputerUseView
      state={state}
      detail={state === 'working' ? 'Opened Safari' : undefined}
      onChange={(next) => setState(next ? 'asking' : 'off')}
      onChooseModels={() => undefined}
    />
  );
}

function VoicePanel({ initial }: { initial?: FastComputerUseState }) {
  return (
    <section className="mx-auto flex w-full max-w-md flex-col gap-3 rounded-lg border border-po-border-soft bg-po-panel p-4 text-base text-po-text">
      <h2 className="font-semibold text-po-hi">Voice</h2>
      <VoiceActivityCard
        state={{
          kind: 'live',
          realtime: { connection: 'connected', listening: true, speaking: false, muted: false },
          interrupted: false,
        }}
        actions={{ mute: () => undefined, interrupt: () => undefined, end: () => undefined }}
        pending={false}
        error={null}
        fastComputerUse={<FastComputerUse initial={initial} />}
      />
    </section>
  );
}

const MODELS = ['Anthropic · Claude Haiku 5.5', 'OpenAI Codex · GPT-6 Luna', 'OpenAI Codex · GPT-6.1 Terra'];

function FastModels({ initial }: { initial: readonly string[] }) {
  const [order, setOrder] = useState(initial);
  const move = (index: number, offset: number) => {
    const next = [...order];
    next.splice(index + offset, 0, ...next.splice(index, 1));
    setOrder(next);
  };
  const available = MODELS.filter((model) => !order.includes(model));
  return (
    <SettingsCard>
      <SettingsRow>
        <SettingsRowText>
          <SettingsRowTitle>Fast computer use models</SettingsRowTitle>
          <SettingsRowDescription>
            {order.length
              ? 'Tried in this order, then the Fast tier.'
              : 'None chosen, so Po uses the Fast tier from Model tiers.'}
          </SettingsRowDescription>
        </SettingsRowText>
        {available.length > 0 && (
          <Select value="" onValueChange={(value) => value && setOrder([...order, value])}>
            <SelectTrigger aria-label="Add a Fast computer use model" className="min-h-11 w-full sm:min-h-8 sm:w-64">
              <SelectValue placeholder="Add model" />
            </SelectTrigger>
            <SelectContent>
              {available.map((model) => (
                <SelectItem key={model} value={model}>
                  {model}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </SettingsRow>
      {order.map((model, index) => (
        <SettingsRow key={model} className="flex-nowrap gap-3 py-2">
          <span className="w-6 shrink-0 text-sm text-po-dim tabular-nums">{index + 1}</span>
          <SettingsRowText>
            <SettingsRowTitle>{model}</SettingsRowTitle>
          </SettingsRowText>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="min-h-11 min-w-11 sm:min-h-8 sm:min-w-8"
                aria-label={'Actions for ' + model}
              >
                <KebabIcon aria-hidden className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {index > 0 && <DropdownMenuItem onSelect={() => move(index, -1)}>Move up</DropdownMenuItem>}
              {index < order.length - 1 && (
                <DropdownMenuItem onSelect={() => move(index, 1)}>Move down</DropdownMenuItem>
              )}
              <DropdownMenuItem onSelect={() => setOrder(order.filter((item) => item !== model))}>
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </SettingsRow>
      ))}
    </SettingsCard>
  );
}

const meta = { title: 'Voice/FastComputerUse', component: FastComputerUse, tags: ['style-system', 'mockup'] };
export default meta;

const STATES: readonly FastComputerUseState[] = ['off', 'asking', 'on', 'working', 'no-model'];
export const Playground = { render: () => <VoicePanel /> };
function Themed({ dark = false, children }: { dark?: boolean; children: ReactNode }) {
  return (
    <div
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      data-theme={dark ? 'po-nord-dark' : 'po-one-light'}
      className="bg-po-bg p-4 font-sans text-po-text"
    >
      {children}
    </div>
  );
}

function States() {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {STATES.map((state) => (
        <VoicePanel key={state} initial={state} />
      ))}
    </div>
  );
}

export const AllStates = {
  render: () => (
    <Themed>
      <States />
    </Themed>
  ),
};
export const AllStatesDark = {
  render: () => (
    <Themed dark>
      <States />
    </Themed>
  ),
};
export const Models = {
  render: () => (
    <Themed>
      <div className="flex flex-col gap-4">
        <FastModels initial={MODELS.slice(0, 2)} />
        <FastModels initial={[]} />
      </div>
    </Themed>
  ),
};
