import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf, Input, Sheet, SheetContent, SheetHeader, SheetTitle } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Alert, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CompletionSheet, type CompletionSource } from './CompletionSheet';

export interface PeopleComposer {
  hasOtherMember?: boolean;
  pendingOff?: boolean;
  setParticipation?: (state: 'on' | 'off') => Promise<boolean>;
  directory?: CompletionSource['directory'];
  value: string;
  onChangeText: (text: string) => void;
  onSend: () => void | Promise<void>;
  disabled: boolean;
  assistantOff: boolean;
  selected: boolean;
  onSelect: (people: boolean) => void;
  onAttach?: () => void | Promise<void>;
  attachments?: readonly { id: string; name: string; remove: () => void }[];
  error?: string;
  entries: readonly {
    id: string;
    author?: string;
    text: string;
    time?: string;
    mine?: boolean;
    share?: () => Promise<boolean>;
  }[];
}

export function Destination({
  people,
  name,
  onDismiss,
  only = false,
  locked = false,
  more,
  busy,
  draft,
  queue,
  steer,
}: {
  people: Pick<
    PeopleComposer,
    'assistantOff' | 'onSelect' | 'disabled' | 'pendingOff' | 'setParticipation' | 'directory'
  >;
  onDismiss?: () => void;
  more?: () => void;
  busy?: boolean;
  draft?: string;
  queue?: () => void;
  steer?: () => void;
  name?: string;
  only?: boolean;
  locked?: boolean;
}) {
  const t = useT();
  const [open, setVisible] = useState(Boolean(onDismiss));
  const setOpen = (visible: boolean) => {
    setVisible(visible);
    if (!visible) onDismiss?.();
  };
  const [panel, setPanel] = useState<'destination' | 'participants' | 'confirm'>(
    people.assistantOff || locked ? 'participants' : 'destination',
  );
  const [failed, setFailed] = useState(false);
  const participants = t('nativeDashboard.room.participants', 'Participants');
  const off = t('nativeDashboard.room.turnOff', 'Turn off assistant');
  const change = async (state: 'on' | 'off') => {
    if (people.disabled || !people.setParticipation) return;
    setFailed(false);
    if (await people.setParticipation(state)) setOpen(false);
    else setFailed(true);
  };
  const label = t('nativeDashboard.people.only', 'People only');
  return (
    <>
      {!onDismiss ? (
        <Button
          variant="ghost"
          size="card"
          style={styles.touch}
          onPress={() => {
            setFailed(false);
            setPanel(locked || people.assistantOff ? 'participants' : 'destination');
            setOpen(true);
          }}
        >
          {only
            ? label
            : t('nativeDashboard.people.assistant', '{name} + people', {
                name: name ?? t('nativeDashboard.people.default', 'Assistant'),
              })}
        </Button>
      ) : null}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>
              {panel === 'participants'
                ? participants
                : panel === 'confirm'
                  ? off
                  : t('nativeDashboard.room.destination', 'Message destination')}
            </SheetTitle>
          </SheetHeader>
          {failed ? (
            <Text accessibilityRole="alert" style={styles.text}>
              {t('nativeDashboard.room.failed', 'Could not confirm the change. Check the session state.')}
            </Text>
          ) : null}
          {panel === 'confirm' ? (
            <>
              {busy ? <Text style={styles.busy}>{t('nativeDashboard.room.busy', 'Busy')}</Text> : null}
              <Text style={styles.text}>
                {t(
                  'nativeDashboard.room.impact',
                  'The assistant will stop after the current action. Completed actions cannot be undone. Queued messages will be held for their authors.',
                )}
              </Text>
              <Text style={styles.text}>
                {t('nativeDashboard.room.continue', 'People can keep talking. Ask once will be unavailable.')}
              </Text>
              <Button
                style={styles.touch}
                variant="primary"
                disabled={people.disabled || people.assistantOff || !people.setParticipation}
                onPress={() => change('off')}
              >
                {t('nativeDashboard.room.after', 'Turn off after this action')}
              </Button>
              <Button style={styles.touch} variant="ghost" onPress={() => setOpen(false)}>
                {t('nativeDashboard.room.keep', 'Keep assistant on')}
              </Button>
            </>
          ) : panel === 'participants' ? (
            <>
              {people.directory?.audience ? (
                <Text style={styles.title}>
                  {t('nativeDashboard.room.audience', 'Shared with {team} ({count})', {
                    team: people.directory.audience,
                    count: people.directory.members?.length ?? 0,
                  })}
                </Text>
              ) : null}
              {people.directory?.present ? (
                <View style={styles.touch}>
                  <Text style={styles.title}>{t('nativeDashboard.room.here', 'Here now')}</Text>
                  <Text style={styles.text}>{people.directory.present.join(', ') || '0'}</Text>
                </View>
              ) : null}
              {people.directory?.active !== undefined ? (
                <View style={styles.touch}>
                  <Text style={styles.title}>{t('nativeDashboard.room.active', 'Active contributors')}</Text>
                  <Text style={styles.text}>{people.directory.active}</Text>
                </View>
              ) : null}
              <Text style={styles.text}>
                {t(
                  'nativeDashboard.room.history',
                  'New readers can see earlier assistant messages, People-only notes and attachments.',
                )}
              </Text>
              <Text style={styles.title}>
                {people.pendingOff
                  ? t('nativeDashboard.room.pending', 'Turning off assistant')
                  : people.assistantOff
                    ? t('nativeDashboard.room.off', 'Assistant off')
                    : t('nativeDashboard.room.on', 'Assistant on')}
              </Text>
              {people.setParticipation ? (
                <Button
                  style={styles.touch}
                  disabled={people.disabled || people.pendingOff}
                  onPress={() => (people.assistantOff ? change('on') : busy ? setPanel('confirm') : change('off'))}
                >
                  {people.assistantOff ? t('nativeDashboard.room.turnOn', 'Turn on assistant') : off}
                </Button>
              ) : null}
              <Button style={styles.touch} variant="ghost" disabled>
                {t('nativeDashboard.mentions.unavailable', 'Ask once unavailable')}
              </Button>
            </>
          ) : (
            <>
              {busy && !only ? (
                <>
                  <Text style={styles.busy}>{t('nativeDashboard.room.busy', 'Busy')}</Text>
                  <Text style={styles.text}>{draft}</Text>
                  <Button
                    style={styles.touch}
                    variant="primary"
                    disabled={!queue}
                    onPress={() => {
                      setOpen(false);
                      queue?.();
                    }}
                  >
                    {t('nativeDashboard.room.queue', 'Queue after this reply')}
                  </Button>
                  <Button
                    style={styles.touch}
                    variant="ghost"
                    disabled={!steer}
                    onPress={() => {
                      setOpen(false);
                      steer?.();
                    }}
                  >
                    {t('nativeDashboard.room.steer', 'Add to this reply')}
                  </Button>
                </>
              ) : null}
              {only ? (
                <Text style={styles.text}>
                  {t(
                    'nativeDashboard.people.separate',
                    'Your note stays here. Switching restores your separate assistant draft without copying notes, quotes or files.',
                  )}
                </Text>
              ) : null}
              <Button
                variant={busy && !only ? 'ghost' : 'primary'}
                style={styles.touch}
                disabled={locked || people.assistantOff}
                onPress={() => {
                  setOpen(false);
                  people.onSelect(!only);
                }}
              >
                {only ? t('nativeDashboard.people.restore', 'Restore assistant draft') : label}
              </Button>
              {more ? (
                <Button
                  variant="ghost"
                  style={styles.touch}
                  onPress={() => {
                    setOpen(false);
                    more();
                  }}
                >
                  {t('nativeDashboard.room.more', '+ More actions')}
                </Button>
              ) : null}
              <Button style={styles.touch} variant="ghost" onPress={() => setPanel('participants')}>
                {participants}
              </Button>
              {only ? (
                <Button variant="ghost" style={styles.touch} onPress={() => setOpen(false)}>
                  {t('nativeDashboard.people.keep', 'Keep writing')}
                </Button>
              ) : null}
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
function Disclosure() {
  const t = useT();
  return (
    <Text style={styles.private}>{t('nativeDashboard.people.hidden', 'People only · Hidden from assistants')}</Text>
  );
}

function ShareNote({ text, share }: { text: string; share: () => Promise<boolean> }) {
  const t = useT();
  const [status, setStatus] = useState<'private' | 'sending' | 'shared' | 'failed'>('private');
  const label = t('nativeDashboard.people.share', 'Share with assistant');
  const preview = () =>
    Alert.alert(
      label,
      text.replaceAll(/@session:/gi, '@session :') +
        '\n\n' +
        t(
          'nativeDashboard.people.disclosure',
          'The assistant can use this copy in future replies. Attachments stay private. No access is granted.',
        ),
      [
        { text: t('nativeDashboard.people.cancel', 'Cancel'), style: 'cancel' },
        {
          text: label,
          onPress: () => {
            setStatus('sending');
            void share().then((ok) => setStatus(ok ? 'shared' : 'failed'));
          },
        },
      ],
    );
  return status === 'shared' ? (
    <Text style={styles.text}>{t('nativeDashboard.people.shared', 'Shared with assistant')}</Text>
  ) : (
    <>
      {status === 'failed' ? (
        <Text accessibilityRole="alert" style={styles.text}>
          {t('nativeDashboard.people.unconfirmed', 'Sharing could not be confirmed.')}
        </Text>
      ) : null}
      <Button variant="primary" size="card" style={styles.touch} disabled={status === 'sending'} onPress={preview}>
        {label}
      </Button>
    </>
  );
}

// Never hand private text to Markdown, message cards, plugin regions or assistant draft actions.
export function PeopleJournal({ entries }: { entries: PeopleComposer['entries'] }) {
  const t = useT();
  return (
    <View style={styles.journal}>
      {entries.map((entry) => (
        <View key={entry.id} style={[styles.entry, entry.mine && styles.mine]}>
          <Disclosure />
          <View style={styles.note}>
            <Text style={styles.title}>
              {entry.author ?? t('nativeDashboard.people.unknown', 'Sender not recorded')}
              {entry.time ? ' · ' + entry.time : ''}
            </Text>
            <Text style={styles.text}>{entry.text}</Text>
          </View>
          {entry.share ? <ShareNote text={entry.text} share={entry.share} /> : null}
        </View>
      ))}
    </View>
  );
}
export function PeopleDock({
  people,
  locked,
  source,
  busy,
}: {
  busy?: boolean;
  people: PeopleComposer;
  locked: boolean;
  source?: Pick<CompletionSource, 'sessions' | 'searchFiles'>;
}) {
  const [mentions, setMentions] = useState(false);
  const t = useT();
  return (
    <View style={styles.dock}>
      <View style={styles.box}>
        <Disclosure />
        <Input
          accessibilityLabel={t('nativeDashboard.composer.message', 'Message')}
          multiline
          value={people.value}
          onChangeText={people.onChangeText}
          disabled={people.disabled}
          style={styles.input}
        />
        {people.attachments?.map((file) => (
          <Button key={file.id} disabled={people.disabled} variant="ghost" onPress={file.remove}>
            {file.name} ×
          </Button>
        ))}
        {people.error ? (
          <Text accessibilityRole="alert" style={styles.text}>
            {people.error}
          </Text>
        ) : null}
        <View style={styles.row}>
          <Button
            variant="ghost"
            size="card"
            style={styles.touch}
            disabled={people.disabled || !people.onAttach}
            accessibilityLabel={t('nativeDashboard.composer.uploadFile', 'Upload a file')}
            onPress={people.onAttach}
          >
            +
          </Button>
          <Destination people={people} only locked={locked} busy={busy} />
          <Button
            variant="ghost"
            size="card"
            style={styles.touch}
            disabled={people.disabled}
            onPress={() => setMentions(true)}
          >
            @
          </Button>
          {mentions ? (
            <CompletionSheet
              open
              onOpenChange={setMentions}
              defaultKind="file"
              source={{
                commands: [],
                searchFiles: source?.searchFiles ?? (async () => []),
                sessions: source?.sessions,
                directory: people.directory,
                peopleOnly: true,
              }}
              onPick={(_, item) => people.onChangeText(people.value + item.insert)}
            />
          ) : null}
        </View>
      </View>
      <Button
        variant="primary"
        size="card"
        style={styles.touch}
        disabled={people.disabled || !people.value.trim()}
        onPress={() => people.onSend()}
      >
        {t('nativeDashboard.people.send', 'Send to people')}
      </Button>
    </View>
  );
}
const styles = StyleSheet.create((theme, rt) => ({
  journal: { backgroundColor: theme.colors.bg, padding: theme.spacing(5), gap: theme.spacing(3.5) },
  entry: { gap: theme.spacing(3.5) },
  mine: { marginLeft: theme.spacing(9), gap: theme.spacing(2.5) },
  note: { minHeight: 48, paddingVertical: theme.spacing(2.5), borderBottomWidth: 1, borderColor: theme.colors.border },
  dock: {
    backgroundColor: theme.colors.bg,
    padding: theme.spacing(5),
    paddingBottom: theme.spacing(5) + (rt.insets.ime > 0 ? 0 : rt.insets.bottom),
    gap: theme.spacing(3.5),
  },
  box: {
    padding: theme.spacing(3),
    gap: theme.spacing(2),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.lg,
  },
  input: { minHeight: 48, maxHeight: theme.spacing(24) },
  busy: {
    color: theme.colors.blue,
    backgroundColor: theme.colors['tint-blue'],
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    padding: theme.spacing(2),
  },
  touch: { minHeight: 48, minWidth: 48 },
  row: { flexWrap: 'wrap', alignItems: 'center', flexDirection: 'row', gap: theme.spacing(2) },
  private: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors['tint-violet'],
    color: theme.colors.text,
    fontWeight: theme.fontWeight.semibold,
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    color: theme.colors.text,
    fontWeight: theme.fontWeight.semibold,
  },
  text: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    color: theme.colors.text,
  },
}));
