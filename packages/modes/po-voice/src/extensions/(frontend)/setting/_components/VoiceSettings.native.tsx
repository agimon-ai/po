import { useT } from '@agimon-ai/po-core/native';
import { createApiClient, sessionApiAddress, type SettingsPanelProps } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  CheckIcon,
  ChevronRightIcon,
  fontOf,
  Input,
  ListRow,
  LockIcon,
  Panel,
  SectionLabel,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { routes } from '../../../../types/apiRoutes';
import {
  checkNativeLiveStatus,
  type NativeLiveStatus,
} from '../../../workspaces/sessions/(frontend)/_lib/nativeVoiceController.native';
import { useVoiceHandoff } from '../../../workspaces/sessions/(frontend)/_lib/useVoiceHandoff.native';
import { VoiceDeviceRows } from '../../../workspaces/sessions/(frontend)/fill/_components/VoiceOwnershipView.native';
import {
  readVoiceConfig,
  type VoiceConfig,
  type VoiceFieldId,
  voiceFieldIsNumber,
  voiceFieldOptions,
  voiceValueLabels,
  type VoiceValueLabels,
  voiceValueProblem,
  writeVoiceValue,
} from '../_lib/voicePanel.native';

/*
 * The native Voice settings page. The host draws the heading and the scroll; this draws the
 * groups and the two editors a row opens: a picker for a fixed list, a field for a value.
 */

export type VoiceMode = 'live' | 'legacy';

function Group({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <View style={styles.group}>
      <View style={styles.groupHead}>
        <SectionLabel>{label}</SectionLabel>
        {hint ? <Text style={styles.groupHint}>{hint}</Text> : null}
      </View>
      <Panel style={styles.card}>{children}</Panel>
    </View>
  );
}

function Row({
  title,
  value,
  children,
  onPress,
  last = false,
}: {
  title: string;
  value?: string;
  children?: ReactNode;
  /** A row that opens an editor wears a chevron. */
  onPress?: () => void;
  last?: boolean;
}) {
  const content = (
    <>
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {value ? <Text style={styles.rowValue}>{value}</Text> : null}
      </View>
      {children}
      {onPress ? <ChevronRightIcon size={16} color="faint" /> : null}
    </>
  );
  return onPress ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={value ? `${title}, ${value}` : title}
      onPress={onPress}
      style={({ pressed }) => [styles.row, !last && styles.divider, pressed && styles.pressed]}
    >
      {content}
    </Pressable>
  ) : (
    <View style={[styles.row, !last && styles.divider]}>{content}</View>
  );
}

function ModeRow({
  title,
  detail,
  selected,
  onPress,
  last,
}: {
  title: string;
  detail: string;
  selected: boolean;
  onPress?: () => void;
  last?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => [styles.row, !last && styles.divider, pressed && styles.pressed]}
    >
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        <Text style={styles.rowValue}>{detail}</Text>
      </View>
      {selected ? <CheckIcon size={18} color="green" /> : <View style={styles.checkSpace} />}
    </Pressable>
  );
}

export interface VoiceSettingsViewProps {
  mode: VoiceMode;
  /** Absent while the computer is asked. */
  signedIn?: boolean;
  /** Live sign-in preflight state when checking, unknown, failed, or unsupported. */
  liveStatus?: NativeLiveStatus;
  labels: VoiceValueLabels;
  error?: string;
  onMode?: (mode: VoiceMode) => void;
  onSignIn?: () => void;
  onRetryLiveStatus?: () => void;
  onEdit?: (id: VoiceFieldId) => void;
}

export function VoiceSettingsView({
  mode,
  signedIn,
  liveStatus,
  labels,
  error,
  onMode,
  onSignIn,
  onRetryLiveStatus,
  onEdit,
}: VoiceSettingsViewProps) {
  const t = useT();
  const edit = (id: VoiceFieldId) => () => onEdit?.(id);
  return (
    <View style={styles.page}>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      <Group
        label={t('voice.ui.newSessionsStartWith', 'New sessions start with')}
        hint={t(
          'voice.ui.startVoiceFromTheMicOrTheVoicePillInASession',
          'Start voice from the mic or the voice pill in a session.',
        )}
      >
        <ModeRow
          title={t('voice.ui.dailyWork', 'Daily work')}
          detail={t(
            'voice.ui.sayARequestPoTranscribesItOnYourComputerAndNarratesAsItWorks',
            'Say a request, Po transcribes it on your computer and narrates as it works.',
          )}
          selected={mode === 'legacy'}
          onPress={() => onMode?.('legacy')}
        />
        <ModeRow
          title={t('voice.ui.liveConversation', 'Live conversation')}
          detail={t(
            'voice.ui.experimentalBackAndForthTalkThatAnswersAsYouSpeak',
            'Experimental. Back-and-forth talk that answers as you speak.',
          )}
          selected={mode === 'live'}
          onPress={() => onMode?.('live')}
          last
        />
      </Group>

      <Group label={t('voice.ui.liveConversation', 'Live conversation')}>
        <Row
          title={t('voice.ui.openaiCodex', 'OpenAI Codex')}
          value={
            signedIn === false
              ? t('voice.ui.signInWheneverYouAreReady', 'Sign in whenever you are ready.')
              : liveStatus?.kind === 'checking'
                ? t('voice.ui.checkingLiveSignIn', 'Checking Live sign-in…')
                : t('voice.ui.liveUsesThisSignIn', 'Live uses this sign-in.')
          }
        >
          {signedIn === true ? <Badge tone="violet">{t('voice.ui.signedIn', 'Signed in')}</Badge> : null}
          {signedIn === false ? (
            <Button variant="outline" size="card" onPress={onSignIn}>
              {t('voice.ui.signIn', 'Sign in')}
            </Button>
          ) : null}
        </Row>
        {liveStatus?.kind === 'failed' || liveStatus?.kind === 'unknown' || liveStatus?.kind === 'unsupported' ? (
          <View style={[styles.preflightBox, styles.divider]}>
            <Text style={styles.preflightAlert} accessibilityRole="alert">
              {liveStatus.kind === 'unsupported'
                ? t('voice.ui.liveStatusUnsupported', 'This computer does not support Live status checks.')
                : liveStatus.kind === 'failed'
                  ? t('voice.ui.liveStatusFailed', 'Live status check failed.')
                  : t('voice.ui.liveStatusUnknown', 'Po could not confirm Live sign-in.')}
            </Text>
            {onRetryLiveStatus ? (
              <Button variant="outline" size="card" onPress={onRetryLiveStatus}>
                {t('voice.ui.retryLiveStatus', 'Try again')}
              </Button>
            ) : null}
            {liveStatus.unknownCount >= 2 && liveStatus.kind === 'unknown' ? (
              <Text style={styles.rowValue}>
                {t('voice.ui.openVoiceToStartAnyway', 'To try starting Live anyway, open Voice in a session.')}
              </Text>
            ) : null}
          </View>
        ) : null}
        <Row title={t('voice.ui.voiceLowercase', 'Voice')} value={labels.liveVoice} onPress={edit('live-voice')} last />
      </Group>

      <Group label={t('voice.ui.dailyWork', 'Daily work')}>
        <Row title={t('voice.ui.transcriber', 'Transcriber')} value={labels.engine} onPress={edit('engine')} />
        <Row title={t('voice.ui.language', 'Language')} value={labels.language} onPress={edit('language')} />
        <Row
          title={t('voice.ui.silenceBeforeSending', 'Silence before sending')}
          value={labels.endpoint}
          onPress={edit('endpoint')}
          last
        />
      </Group>

      <Group label={t('voice.ui.narration', 'Narration')}>
        <Row
          title={t('voice.ui.narrationVoice', 'Narration voice')}
          value={labels.narrationVoice}
          onPress={edit('narration-voice')}
        />
        <Row
          title={t('voice.ui.narrationRate', 'Narration rate')}
          value={labels.narrationRate}
          onPress={edit('narration-rate')}
          last
        />
      </Group>

      <View style={styles.onComputer}>
        <LockIcon size={14} color="dim" />
        <Text style={styles.onComputerText}>
          {t(
            'voice.ui.transcriberFilesAndModelsAreSetOnYourComputer',
            'Transcriber files and models are set on your computer.',
          )}
        </Text>
      </View>
    </View>
  );
}

export type ChoiceField = 'live-voice' | 'engine';
export type ValueField = 'language' | 'endpoint' | 'narration-voice' | 'narration-rate';

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function editorCopy(t: ReturnType<typeof useT>) {
  const CHOICE_COPY: Record<ChoiceField, { title: string; label: (value: string) => string; detail?: string }> = {
    'live-voice': {
      title: t('voice.settings.Voice', 'Voice'),
      label: sentence,
      detail: t('voice.settings.HowLiveSoundsWhenItAnswers', 'How Live sounds when it answers.'),
    },
    engine: {
      title: t('voice.settings.Transcriber', 'Transcriber'),
      label: (value) => (value === 'auto' ? 'Auto' : value),
    },
  };

  const VALUE_COPY: Record<ValueField, { title: string; hint: string; placeholder: string }> = {
    language: {
      title: t('voice.settings.Language', 'Language'),
      hint: t(
        'voice.settings.ALanguageCodeSuchAsEnOrAutoToDetectIt',
        'A language code such as en, or auto to detect it.',
      ),
      placeholder: 'auto',
    },
    endpoint: {
      title: t('voice.settings.SilenceBeforeSending', 'Silence before sending'),
      hint: t(
        'voice.settings.HowLongPoWaitsAfterYouStopTalkingInMillisecondsTheDefaultIs3000',
        'How long Po waits after you stop talking, in milliseconds. The default is 3000.',
      ),
      placeholder: '3000',
    },
    'narration-voice': {
      title: t('voice.settings.NarrationVoice', 'Narration voice'),
      hint: t(
        'voice.settings.AVoiceNameFromYourComputerSuchAsSamantha',
        'A voice name from your computer, such as Samantha.',
      ),
      placeholder: t('voice.settings.systemDefault', 'System default'),
    },
    'narration-rate': {
      title: t('voice.settings.NarrationRate', 'Narration rate'),
      hint: t('voice.settings.WordsAMinuteNormalIs180', 'Words a minute. Normal is 180.'),
      placeholder: '180',
    },
  };

  return { choices: CHOICE_COPY, values: VALUE_COPY };
}
/** A picker for a fixed list: tap a choice to save it. */
export function VoiceChoiceSheet({
  field,
  value,
  open,
  onOpenChange,
  onChoose,
}: {
  field: ChoiceField;
  /** The saved value; absent means the default is in use. */
  value?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onChoose?: (value: string | null) => void;
}) {
  const t = useT();
  const copy = editorCopy(t).choices[field];
  const choices = [null, ...voiceFieldOptions(field)];
  return (
    <Sheet open={open} defaultOpen={open === undefined} onOpenChange={onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{copy.title}</SheetTitle>
          {copy.detail ? <SheetDescription>{copy.detail}</SheetDescription> : null}
        </SheetHeader>
        <SheetBody style={styles.sheetBody}>
          <View style={styles.list}>
            {choices.map((choice, index) => {
              const chosen = choice === (value ?? null);
              return (
                <ListRow
                  key={choice ?? 'default'}
                  title={choice === null ? t('voice.ui.useTheDefault', 'Use the default') : copy.label(choice)}
                  {...(choice === null && field === 'engine'
                    ? {
                        description: t(
                          'voice.ui.autoUsesTheFirstOneItFindsLowercase',
                          'Auto, uses the first one it finds',
                        ),
                      }
                    : {})}
                  trailing={chosen ? <CheckIcon size={18} color="green" /> : undefined}
                  selected={chosen}
                  disclosure={false}
                  onPress={() => onChoose?.(choice)}
                  style={index > 0 && styles.listDivider}
                />
              );
            })}
          </View>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

/** A field for one value: Save keeps what was typed, Use default clears it. */
export function VoiceValueSheet({
  field,
  draft,
  error,
  saving = false,
  open,
  onOpenChange,
  onDraftChange,
  onSave,
  onUseDefault,
}: {
  field: ValueField;
  draft: string;
  error?: string;
  saving?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onDraftChange?: (draft: string) => void;
  onSave?: () => void;
  onUseDefault?: () => void;
}) {
  const t = useT();
  const copy = editorCopy(t).values[field];
  return (
    <Sheet open={open} defaultOpen={open === undefined} onOpenChange={onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{copy.title}</SheetTitle>
          <SheetDescription>{copy.hint}</SheetDescription>
        </SheetHeader>
        <SheetBody style={styles.sheetBody}>
          <Input
            accessibilityLabel={copy.title}
            value={draft}
            placeholder={copy.placeholder}
            onChangeText={onDraftChange}
            keyboardType={voiceFieldIsNumber(field) ? 'number-pad' : 'default'}
            autoCapitalize="none"
            invalid={error !== undefined}
            disabled={saving}
            onSubmitEditing={onSave}
          />
          {error ? (
            <Text style={styles.error} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
        </SheetBody>
        <SheetFooter style={styles.sheetFooter}>
          <Button variant="primary" size="lg" onPress={onSave} disabled={saving}>
            {t('voice.ui.save', 'Save')}
          </Button>
          <Button variant="ghost" size="lg" onPress={onUseDefault} disabled={saving}>
            {t('voice.ui.useDefault', 'Use default')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

const isChoice = (id: VoiceFieldId): id is ChoiceField => id === 'live-voice' || id === 'engine';
const isValue = (id: VoiceFieldId): id is ValueField => id !== 'mode' && !isChoice(id);

/** The page the host mounts: reads the computer's voice keys and saves each row on its own. */
export function VoicePanel({ activeSessionId, request, requestWithStepUp, openSettings }: SettingsPanelProps) {
  const t = useT();
  const handoff = useVoiceHandoff(activeSessionId ?? null);
  const [config, setConfig] = useState<VoiceConfig>({ values: {}, hash: '' });
  const [error, setError] = useState<string>();
  const [statusRead, setStatusRead] = useState<{
    request: SettingsPanelProps['request'];
    retry: number;
    result: NativeLiveStatus;
  }>();
  const [editing, setEditing] = useState<VoiceFieldId | null>(null);
  const [draft, setDraft] = useState('');
  const [sheetError, setSheetError] = useState<string>();
  const [saving, setSaving] = useState(false);

  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let live = true;
    void readVoiceConfig(request).then((read) => {
      if (!live) return;
      if (read.ok) setConfig(read.config);
      setError(read.ok ? undefined : read.error);
    });
    return () => {
      live = false;
    };
  }, [request]);

  useEffect(() => {
    let live = true;
    const api = createApiClient(routes, {
      scopes: ['host'] as const,
      basePath: 'voice',
      transport: request,
      sessionAddress: sessionApiAddress,
    });
    void checkNativeLiveStatus(api.host.liveStatus, 0).then((status) => {
      if (!live) return;
      setStatusRead((last) => ({
        request,
        retry,
        result: {
          ...status,
          unknownCount:
            status.kind === 'unknown' && last?.request === request ? last.result.unknownCount + 1 : status.unknownCount,
        },
      }));
    });
    return () => {
      live = false;
    };
  }, [request, retry]);
  const liveStatus: NativeLiveStatus =
    statusRead?.request === request && statusRead.retry === retry
      ? statusRead.result
      : { kind: 'checking', unknownCount: 0 };
  const signedIn = liveStatus.kind === 'signed-in' ? true : liveStatus.kind === 'signed-out' ? false : undefined;

  const save = useCallback(
    async (id: VoiceFieldId, value: string | null): Promise<boolean> => {
      setSaving(true);
      const written = await writeVoiceValue(requestWithStepUp, id, value, config.hash);
      setSaving(false);
      if (!written.ok) {
        if (editing === null) setError(written.error);
        else setSheetError(written.error);
        return false;
      }
      setConfig(written.config);
      setError(undefined);
      return true;
    },
    [config.hash, editing, requestWithStepUp],
  );

  const close = () => {
    setEditing(null);
    setSheetError(undefined);
  };
  const open = (id: VoiceFieldId) => {
    setDraft(config.values[id] ?? '');
    setSheetError(undefined);
    setEditing(id);
  };
  const saveDraft = (id: VoiceFieldId) => {
    const problem = voiceValueProblem(id, draft, t);
    if (problem) {
      setSheetError(problem);
      return;
    }
    void save(id, draft.trim()).then((saved) => saved && close());
  };

  return (
    <>
      {handoff.devices.length ? (
        <View style={styles.page}>
          <ListRow
            title={t('voice.ui.authorizedDevices', 'Authorized devices')}
            description={t(
              'voice.ui.chooseVoiceDestination',
              'Choose a destination for Voice. Selecting a device won’t move an active session.',
            )}
          />
          <VoiceDeviceRows handoff={handoff} />
          <Text style={styles.rowValue}>
            {t('voice.ui.destination', 'Destination: {device}', {
              device: handoff.selected?.label ?? t('voice.ui.notSelected', 'Not selected'),
            })}
          </Text>
        </View>
      ) : null}
      <VoiceSettingsView
        mode={config.values.mode === 'live' ? 'live' : 'legacy'}
        labels={voiceValueLabels(config.values, t)}
        {...(signedIn === undefined ? {} : { signedIn })}
        liveStatus={liveStatus}
        {...(error ? { error } : {})}
        onMode={(mode) => void save('mode', mode)}
        onSignIn={() => openSettings?.('providers', { anchor: 'openai-codex' })}
        onRetryLiveStatus={() => setRetry((value) => value + 1)}
        onEdit={open}
      />
      {editing !== null && isChoice(editing) ? (
        <VoiceChoiceSheet
          field={editing}
          {...(config.values[editing] === undefined ? {} : { value: config.values[editing] })}
          open
          onOpenChange={(next) => !next && close()}
          onChoose={(value) => void save(editing, value).then((saved) => saved && close())}
        />
      ) : null}
      {editing !== null && isValue(editing) ? (
        <VoiceValueSheet
          field={editing}
          draft={draft}
          {...(sheetError ? { error: sheetError } : {})}
          saving={saving}
          open
          onOpenChange={(next) => !next && close()}
          onDraftChange={(next) => {
            setDraft(next);
            setSheetError(undefined);
          }}
          onSave={() => saveDraft(editing)}
          onUseDefault={() => void save(editing, null).then((saved) => saved && close())}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    page: { gap: theme.spacing(7) },
    group: { gap: theme.spacing(2) },
    groupHead: { gap: theme.spacing(1), paddingHorizontal: theme.spacing(1) },
    groupHint: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    card: { padding: 0, overflow: 'hidden' },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
      minHeight: 44,
    },
    pressed: { backgroundColor: theme.colors['border-soft'] },
    divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
    rowText: { flex: 1, minWidth: 0, gap: 2 },
    rowTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    rowValue: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    preflightBox: {
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
      gap: theme.spacing(2),
      alignItems: 'flex-start',
    },
    preflightAlert: { ...text('sm', theme.colors.yellow), lineHeight: theme.lineHeightRelaxed.sm },
    checkSpace: { width: 18 },
    onComputer: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(1),
    },
    onComputerText: { ...text('sm', theme.colors.dim), flex: 1 },
    error: { ...text('base', theme.colors.red), paddingHorizontal: theme.spacing(1) },
    sheetBody: { gap: theme.spacing(3) },
    sheetFooter: { gap: theme.spacing(2) },
    list: {
      borderRadius: theme.borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors['border-soft'],
      overflow: 'hidden',
    },
    listDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
  };
});

export const CHOICE_COPY = editorCopy((_key, fallback) => fallback).choices;
export const VALUE_COPY = editorCopy((_key, fallback) => fallback).values;
