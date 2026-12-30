import {
  Badge,
  Button,
  Input,
  RadioGroup,
  RadioGroupCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsActions,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  SettingsTitle,
} from '@agimon-ai/po-web-components';
import { useState, type ReactNode } from 'react';

import { VoiceDeviceSelector } from './VoiceDevicesPanel';

/**
 * Design target for one Voice settings page where live and legacy voice are
 * both available. `voice.mode` picks which one a new session starts with; a
 * running session can switch from its Voice panel. Pure presentation with local
 * state: `voice.live.*` does not exist in the config schema yet.
 */

type VoiceMode = 'live' | 'legacy';
type Engine = 'auto' | 'whisper-cpp' | 'openai-whisper' | 'mlx-whisper';

type LiveAuthState = 'signed-in' | 'signed-out' | 'checking' | 'unknown-first' | 'unknown-override' | 'failed';

interface Fixture {
  mode: VoiceMode;
  authState: LiveAuthState;
}

/** Codex realtime V3 voices (codex-rs protocol `RealtimeVoicesList::builtin().v3`). */
const LIVE_VOICES = [
  'juniper',
  'maple',
  'spruce',
  'ember',
  'vale',
  'breeze',
  'arbor',
  'sol',
  'cove',
  'aube',
  'bubbie',
  'haetsal',
  'hanul',
  'himari',
  'leher',
  'miko',
  'neer',
  'porto',
  'rindo',
  'rio',
  'rivage',
  'selva',
  'sonna',
  'tinta',
  'viola',
];
const ENGINES: Engine[] = ['auto', 'whisper-cpp', 'openai-whisper', 'mlx-whisper'];
const ADAPTERS = ['whisper-cpp', 'openai-whisper', 'mlx-whisper'] as const;

function Key({ children }: { children: string }) {
  return <code className="min-w-0 max-w-full break-all font-mono text-sm text-po-dim">{children}</code>;
}

function Row({
  label,
  configKey,
  detail,
  children,
}: {
  label: string;
  configKey?: string;
  detail?: ReactNode;
  children: ReactNode;
}) {
  return (
    <SettingsRow className="flex-col items-stretch gap-3 sm:flex-row sm:items-start">
      <SettingsRowText className="gap-1">
        <SettingsRowTitle className="flex min-h-6 items-center">{label}</SettingsRowTitle>
        {detail === undefined ? null : <SettingsRowDescription>{detail}</SettingsRowDescription>}
        {configKey === undefined ? null : <Key>{configKey}</Key>}
      </SettingsRowText>
      {children}
    </SettingsRow>
  );
}

function Choice({ label, value, options }: { label: string; value: string; options: readonly string[] }) {
  return (
    <Select defaultValue={value}>
      <SelectTrigger aria-label={label} className="w-full text-sm sm:w-64">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option} value={option}>
            {option}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function Field({
  label,
  value = '',
  placeholder,
  type = 'text',
}: {
  label: string;
  value?: string;
  placeholder?: string;
  type?: 'text' | 'number';
}) {
  return (
    <Input
      aria-label={label}
      defaultValue={value}
      type={type}
      spellCheck={false}
      placeholder={placeholder ?? 'Inherit'}
      className="w-full text-sm sm:w-64"
    />
  );
}

function ModeCard({ value, title, detail }: { value: VoiceMode; title: string; detail: string }) {
  return (
    <RadioGroupCard value={value} className="flex flex-col gap-1.5 p-4">
      <span className="text-base font-semibold text-po-hi">{title}</span>
      <span className="text-sm leading-relaxed text-po-dim">{detail}</span>
    </RadioGroupCard>
  );
}

function VoiceSettingsDesign({ fixture }: { fixture: Fixture }) {
  const [mode, setMode] = useState<VoiceMode>(fixture.mode);
  const [engine, setEngine] = useState<Engine>('auto');

  return (
    <div className="min-h-screen w-screen min-w-0 bg-po-bg px-8 py-10 font-sans text-po-text">
      <div className="mx-auto flex w-full max-w-[720px] flex-col">
        <SettingsPage>
          <SettingsHeader>
            <SettingsTitle>Voice</SettingsTitle>
            <SettingsDescription>
              Talk with Po in two ways. Pick what new sessions start with; switch from the Voice panel while voice runs.
            </SettingsDescription>
          </SettingsHeader>

          <SettingsSection>
            <SettingsSectionHeader>
              <SettingsSectionTitle>New sessions start with</SettingsSectionTitle>
              <SettingsSectionDescription>Press v e in a session to start voice.</SettingsSectionDescription>
            </SettingsSectionHeader>
            <RadioGroup
              aria-label="New sessions start with"
              value={mode}
              onValueChange={(next) => setMode(next as VoiceMode)}
              className="grid grid-cols-1 gap-3 sm:grid-cols-2"
            >
              <ModeCard
                value="live"
                title="Live conversation"
                detail="Experimental. Back-and-forth talk that answers as you speak. Best for thinking out loud with Po."
              />
              <ModeCard
                value="legacy"
                title="Daily work"
                detail="Say a request, Po transcribes it on this computer and narrates as it works. Best while Po is busy."
              />
            </RadioGroup>
            <Key>voice.mode</Key>
          </SettingsSection>

          <SettingsSection>
            <SettingsSectionHeader>
              <SettingsSectionTitle>Live conversation</SettingsSectionTitle>
              <SettingsSectionDescription>
                Live handles the talking. Po still does the work in your session.
              </SettingsSectionDescription>
            </SettingsSectionHeader>
            <SettingsCard>
              {fixture.authState === 'signed-in' ? (
                <Row label="OpenAI Codex" detail="Live uses this sign-in.">
                  <Badge tone="violet">Signed in</Badge>
                </Row>
              ) : fixture.authState === 'checking' ? (
                <Row label="OpenAI Codex" detail="Checking sign-in status on this computer.">
                  <Badge tone="neutral">Checking</Badge>
                </Row>
              ) : fixture.authState === 'unknown-first' ? (
                <Row
                  label="OpenAI Codex"
                  detail="Po could not confirm sign-in status. Live mic stays off until status is checked."
                >
                  <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8">
                    Try again
                  </Button>
                </Row>
              ) : fixture.authState === 'unknown-override' ? (
                <Row
                  label="OpenAI Codex"
                  detail="This host still did not report sign-in status. You can retry checking or ask the host to start Live directly."
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8">
                      Try again
                    </Button>
                    <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8">
                      Try starting Live anyway
                    </Button>
                  </div>
                </Row>
              ) : fixture.authState === 'failed' ? (
                <Row label="OpenAI Codex" detail="Could not reach Live status on this host. Live mic stays off.">
                  <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8">
                    Try again
                  </Button>
                </Row>
              ) : (
                <Row label="OpenAI Codex" detail="Live uses your OpenAI Codex sign-in.">
                  <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8">
                    Sign in to OpenAI Codex
                  </Button>
                </Row>
              )}
              <Row label="Voice" configKey="voice.live.voice">
                <Choice label="Voice" value="cove" options={LIVE_VOICES} />
              </Row>
              <Row label="Model" configKey="voice.live.model">
                <Field label="Model" placeholder="gpt-live-1-codex" />
              </Row>
            </SettingsCard>
          </SettingsSection>

          <SettingsSection>
            <SettingsSectionHeader>
              <SettingsSectionTitle>Daily work</SettingsSectionTitle>
              <SettingsSectionDescription>
                Listens with a transcriber on this computer. Dictation from the composer uses the same transcriber.
              </SettingsSectionDescription>
            </SettingsSectionHeader>
            <SettingsCard>
              <Row label="Transcriber" configKey="voice.engine" detail="Auto uses the first one it finds.">
                <Select value={engine} onValueChange={(next) => setEngine(next as Engine)}>
                  <SelectTrigger aria-label="Transcriber" className="w-full text-sm sm:w-64">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ENGINES.map((option) => (
                      <SelectItem key={option} value={option}>
                        {option}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Row>
              <Row label="Language" configKey="voice.language">
                <Field label="Language" placeholder="en" />
              </Row>
              {ADAPTERS.flatMap((adapter) => [
                <Row
                  key={`${adapter}-binary`}
                  label={`${adapter} executable`}
                  configKey={`voice.adapters.${adapter}.binary`}
                >
                  <Field label={`${adapter} executable`} />
                </Row>,
                <Row
                  key={`${adapter}-model`}
                  label={`${adapter} model`}
                  configKey={`voice.adapters.${adapter}.model.${adapter === 'whisper-cpp' ? 'path' : 'id'}`}
                >
                  <Field label={`${adapter} model`} />
                </Row>,
              ])}
              <Row label="Silence before sending (ms)" configKey="voice.autoCapture.utteranceIdleMs">
                <Field label="Silence before sending (ms)" type="number" />
              </Row>
              <Row label="Transcription timeout (ms)" configKey="voice.autoCapture.transcriptionTimeoutMs">
                <Field label="Transcription timeout (ms)" type="number" />
              </Row>
            </SettingsCard>
          </SettingsSection>

          <SettingsSection>
            <SettingsSectionHeader>
              <SettingsSectionTitle>Narration</SettingsSectionTitle>
              <SettingsSectionDescription>
                How daily work corrects what it heard and speaks back.
              </SettingsSectionDescription>
            </SettingsSectionHeader>
            <SettingsCard>
              <Row label="Correction and narration model" configKey="voice.autoCapture.model">
                <Choice
                  label="Correction and narration model"
                  value="provider/model-id"
                  options={['provider/model-id']}
                />
              </Row>
              <Row label="Narration engine" configKey="voice.autoCapture.tts.engine">
                <Choice label="Narration engine" value="macOS say" options={['macOS say']} />
              </Row>
              <Row label="Narration voice" configKey="voice.autoCapture.tts.voice">
                <Field label="Narration voice" />
              </Row>
              <Row label="Narration rate" configKey="voice.autoCapture.tts.rate">
                <Field label="Narration rate" type="number" />
              </Row>
            </SettingsCard>
          </SettingsSection>

          <SettingsActions>
            <Button variant="outline" size="sm" disabled>
              Save
            </Button>
            <SettingsNote>Saves to the global config.</SettingsNote>
          </SettingsActions>
        </SettingsPage>
      </div>
    </div>
  );
}

export const meta = {
  title: 'Voice/Settings design',
  component: VoiceSettingsDesign,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => <VoiceSettingsDesign fixture={{ mode: 'legacy', authState: 'signed-in' }} />,
};
export const LiveDefault = {
  render: () => <VoiceSettingsDesign fixture={{ mode: 'live', authState: 'signed-in' }} />,
};
export const LiveSignedOut = {
  render: () => <VoiceSettingsDesign fixture={{ mode: 'live', authState: 'signed-out' }} />,
};
export const LiveChecking = {
  render: () => <VoiceSettingsDesign fixture={{ mode: 'live', authState: 'checking' }} />,
};
export const LiveUnknownFirst = {
  render: () => <VoiceSettingsDesign fixture={{ mode: 'live', authState: 'unknown-first' }} />,
};
export const LiveUnknownOverride = {
  render: () => <VoiceSettingsDesign fixture={{ mode: 'live', authState: 'unknown-override' }} />,
};
export const LiveFailed = {
  render: () => <VoiceSettingsDesign fixture={{ mode: 'live', authState: 'failed' }} />,
};

function NativeSettingsPreview() {
  const devices = ['iPhone', 'Studio iPad'].map((label, index) => ({
    label,
    logicalDeviceId: index ? 'tablet' : 'phone',
    registrationId: String(index),
    registrationGeneration: 1,
    deviceCatalogRevision: 'catalog',
  }));
  const [selected, select] = useState<(typeof devices)[number]>();
  return (
    <div className="min-h-screen bg-po-bg px-5 py-8 font-sans text-po-text">
      <SettingsPage>
        <SettingsHeader>
          <SettingsTitle>Voice</SettingsTitle>
          <SettingsDescription>Desk Mac · Authorized host</SettingsDescription>
        </SettingsHeader>
        <VoiceDeviceSelector handoff={{ devices, selected, select, localDeviceId: 'phone', pending: false }} />
      </SettingsPage>
    </div>
  );
}

export const AuthorizedDeviceSelector = {
  tags: ['mockup'],
  render: () => <NativeSettingsPreview />,
};
