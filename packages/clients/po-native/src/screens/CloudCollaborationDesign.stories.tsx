import { Button, Input, ChevronRightIcon, fontOf } from '@agimon-ai/po-native-components';
import { useState, type ReactNode } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PhoneFrame, type DesignScheme } from './designFrame';

export const meta = { title: 'Native/Design/Cloud collaboration', tags: ['style-system', 'mockup', 'native'] };
// Required for style-system discovery.
export default meta;
const history = 'New readers can see earlier assistant messages, People-only notes and attachments.';
const audience = 'Shared with Acme Cloud (12 members)';
const privateNote = 'People only · Hidden from assistants';
const profiles = ['Personal profile', 'Organization profile', 'No profile (explicit)', 'Workspace default (inherited)'];
const options = ['Direct @mentions', 'Direct replies', 'All team activity', 'Hide People-only text on lock screen'];
const menu = ['File upload', 'Queue message', 'Prompt template', 'Secret', 'Send to session…'];
const titles = {
  roster: 'Team',
  emptyNode: 'Sessions',
  home: 'Your attention',
  empty: 'Your attention',
  partial: 'Your attention',
  notifications: 'Notifications',
  override: 'Session alerts',
  offline: 'Message unavailable',
  revoked: 'Access removed',
  landing: 'Release checklist',
  hosts: 'Hosts',
  policy: 'Mini Studio',
  renew: 'Sign in again',
  held: 'View only',
  receipt: 'Delivery uncertain',
  rail: 'Sessions',
  filter: 'Sessions',
  create: 'New session',
  shift: 'Audience changed',
  share: 'Share session',
  header: 'Release checklist',
  confirm: 'Turn off Maya?',
  pending: 'Turning off Maya',
  off: 'Assistant off',
  resume: 'Assistant on',
  compose: 'Release checklist',
  busy: 'Release checklist',
  blocked: 'Review required',
  people: 'Release checklist',
  menu: 'Add to message',
  mentions: 'Mention',
  timeline: 'Release checklist',
  approval: 'Approvals',
  paused: 'Approvals',
  consult: 'Ask once',
  reply: 'Release checklist',
  recovery: 'Consult recovery',
  handoff: 'Change assistant',
  destination: 'Message destination',
  participants: 'Participants',
  sheetConfirm: 'Turn off Maya?',
  sheetMentions: 'Mention',
  node: 'Sessions',
  done: 'Release checklist',
};
type Scene = keyof typeof titles;
function Preview({ initial }: { initial: Scene }) {
  const [stack, setStack] = useState<Scene[]>([initial]);
  const page = stack[stack.length - 1] ?? initial;
  const [result, setResult] = useState('');
  const [settings, setSettings] = useState([true, true, false, true]);
  const [mode, setMode] = useState('Follow global');
  const [profile, setProfile] = useState(1);
  const [directReply, setDirectReply] = useState(false);
  const [privateDraft, setPeople] = useState(initial === 'people');
  const [draft, setDraft] = useState('Can we ship the new build today?');
  const [note, setNote] = useState('Check with Priya before sharing.');
  const [assistant, setAssistant] = useState(initial !== 'off' && initial !== 'paused');
  const locked = !assistant || stack.includes('blocked');
  const people = privateDraft || locked;
  const [recovery, setRecovery] = useState('Interrupted');
  const go = (next: Scene) => {
    setResult('');
    setStack([...stack, next]);
  };
  const back = () => {
    setResult('');
    setStack(stack.length > 1 ? stack.slice(0, -1) : ['compose']);
  };
  const sheet = [
    'menu',
    'mentions',
    'sheetMentions',
    'participants',
    'destination',
    'sheetConfirm',
    'confirm',
  ].includes(page);
  const text = (value: string) => <Text style={s.copy}>{value}</Text>;
  const label = (value: string) => <Text style={s.label}>{value}</Text>;
  const hint = (value: string, tone: 'warning' | 'busy' | 'waiting' | 'private' | 'active' | 'error') => (
    <Text style={[s.hint, s[tone]]}>{value}</Text>
  );
  const action = (name: string, press: () => void, primary = false, disabled = false) => (
    <Button
      key={name}
      variant={primary ? 'primary' : 'ghost'}
      size="card"
      style={s.touch}
      disabled={disabled}
      onPress={press}
    >
      {name}
    </Button>
  );
  const row = (name: string, detail: string, press?: () => void, selected?: boolean) => (
    <Pressable
      key={name}
      accessibilityRole={selected !== undefined ? 'radio' : press ? 'button' : 'text'}
      accessibilityState={{ checked: selected }}
      disabled={!press}
      onPress={press}
      style={s.row}
    >
      <View style={s.flex}>
        <Text style={s.title}>{name}</Text>
        {detail ? text(detail) : null}
      </View>
      {selected !== undefined ? (
        <Text style={s.title}>{selected ? '✓' : '○'}</Text>
      ) : press ? (
        <ChevronRightIcon size={18} />
      ) : null}
    </Pressable>
  );
  const finish = (message: string) => {
    go('done');
    setResult(message);
  };
  const dock = (only: boolean) => (
    <View style={s.box}>
      {only ? hint(privateNote, 'private') : null}
      <Input
        accessibilityLabel="Message"
        multiline
        value={only ? note : draft}
        onChangeText={only ? setNote : setDraft}
      />
      <View style={s.line}>
        {action('+', () => go('menu'))}
        {action(only ? 'People only' : 'Maya + people', () => go('destination'), false, locked)}
        {action('@', () => go('mentions'))}
      </View>
    </View>
  );
  const selectMention = (value: string) => {
    if (people) setNote(note + ' ' + value);
    else setDraft(draft + ' ' + value);
    back();
  };
  function content(): ReactNode {
    switch (page) {
      case 'roster':
        return (
          <>
            {label('Priya Shah · Admin')}
            {text('Release engineer')}
            {row('Acme Cloud: 4 active', 'All 12 members can see team sessions', () => go('filter'))}
            {row('Mini Studio: 2 shared', 'Individual grants', () => go('node'))}
            {label('Ari Chen · Member')}
            {text('Product designer')}
            {row('Mini Studio: 0 shared', 'Individual grants', () => go('emptyNode'))}
            {label('You · Owner')}
            {text('Engineering lead')}
          </>
        );
      case 'emptyNode':
      case 'node':
        return (
          <>
            {label('Mini Studio')}
            {action(page === 'node' ? 'Priya Shah ×' : 'Ari Chen ×', () => go('hosts'))}
            {page === 'node' ? (
              <>
                {row('Release checklist', 'Shared · 3 people', () => go('share'))}
                {row('Build notes', 'Shared · 2 people')}
              </>
            ) : (
              text('No sessions shared with Ari on this computer.')
            )}
            {action('Return to roster', () => go('roster'))}
          </>
        );
      case 'home':
      case 'partial':
      case 'empty':
        return (
          <>
            {page === 'partial' ? hint('Mini Studio offline · Showing Cloud items only', 'warning') : null}
            {page === 'empty' ? (
              text('All caught up. No mentions, replies or approvals.')
            ) : (
              <>
                {label('3 attention items')}
                {text('1 mention, 1 direct reply, 1 approval')}
                {row('Priya mentioned you', 'Can we ship today? · 9:42', () => {
                  setDirectReply(false);
                  go('landing');
                })}
                {row('Ari replied to you', 'The build passed. · 9:38', () => {
                  setDirectReply(true);
                  go('landing');
                })}
                {row('Review the release notes', 'Any interacting member · You can review', () => go('approval'))}
              </>
            )}
            {action('Notification settings', () => go('notifications'))}
          </>
        );
      case 'notifications':
        return (
          <>
            {options.map((name, i) =>
              row(name, settings[i] ? 'On' : 'Off', () => setSettings(settings.map((v, j) => (j === i ? !v : v)))),
            )}
            {action('Release checklist alerts', () => go('override'))}
          </>
        );
      case 'override':
        return (
          <>{['Follow global', 'All activity', 'Mute session'].map((x) => row(x, '', () => setMode(x), mode === x))}</>
        );
      case 'offline':
        return (
          <>
            {hint('Offline · Link saved', 'warning')}
            {text('Reconnect to load the original message, even deep in session history.')}
            {action('Retry', () => go('landing'), true)}
          </>
        );
      case 'landing':
        return (
          <>
            {label('Earlier messages · May 12')}
            {directReply ? hint('Ari · 9:38   The build passed.', 'busy') : row('Ari · 9:38', 'The build passed.')}
            {directReply
              ? row('Priya · 9:42', '@You Can we ship today?')
              : hint('Priya · 9:42   @You Can we ship today?', 'busy')}
            {action('Reply', () => go('compose'), true)}
          </>
        );
      case 'hosts':
        return (
          <>
            {row('Acme Cloud', 'Po Cloud team · 12 members · Access follows profile', () => go('create'))}
            {row('Mini Studio', 'Shared team computer · Individual grants', () => go('policy'))}
            {row('My Mac', 'Personal host · Only you')}
          </>
        );
      case 'policy':
        return (
          <>
            {label('Shared team computer')}
            {text(
              'Linked to Acme. Only one team can use this computer at a time. Grant access separately for each person.',
            )}
            {action('Manage sharing', () => go('share'), true)}
          </>
        );
      case 'renew':
        return (
          <>
            {hint('Session expired · 4401', 'warning')}
            {text('Sign in with the same account to reconnect. Your outbox stays on hold.')}
            {action('Sign in', () => go('receipt'), true)}
          </>
        );
      case 'held':
        return (
          <>
            {hint('Access changed · Composer locked', 'warning')}
            {text('Your message is held and will not send automatically.')}
            {row('Unsent · You', draft)}
            {action('Copy text', () => setResult('Text copied in preview'))}
            {action('Discard', () => finish('Held message discarded'))}
          </>
        );
      case 'revoked':
        return (
          <>
            {hint('Access revoked · 4403', 'error')}
            {text('Reconnection stopped. Pending messages are quarantined and unavailable to other accounts.')}
            {action('Return home', () => go('empty'), true)}
          </>
        );
      case 'receipt':
        return (
          <>
            {text('The connection dropped before delivery was confirmed. Check the receipt before resending.')}
            {action('Check receipt', () => finish('Delivered at 9:43 · No duplicate sent'), true)}
          </>
        );
      case 'rail':
      case 'filter':
        return (
          <>
            {page === 'filter' ? action('Priya Shah ×', () => go('rail')) : null}
            {label('Active assistants')}
            {hint('Maya · Working on release notes', 'busy')}
            {row('Release checklist · 1 @mention', audience, () => go('header'))}
            {hint('4 active contributors', 'active')}
            {row('Build notes', 'Assistant off · 2 unread', () => go('off'))}
            {page === 'rail' ? (
              <>
                {row('Planning', 'Private to you')}
                {label('Mini Studio')}
                {row('Device tests', 'Shared · 3 people', () => go('share'))}
              </>
            ) : (
              <>
                {row('API migration', 'Priya · 12 min ago')}
                {row('Rollout', 'Priya · Yesterday')}
                {action('Return to roster', () => go('roster'))}
              </>
            )}
            {action('New session', () => go('create'), true)}
          </>
        );
      case 'create':
        return (
          <>
            {label('Profile and audience')}
            {profiles.map((name, i) =>
              row(
                name,
                [
                  'Private to you · Fixed at creation, updates live',
                  'Shared with Acme Cloud (12 members) · Version-pinned',
                  'Shared with Acme Cloud',
                  'Maya v3 · Organization profile',
                ][i]!,
                () => setProfile(i),
                profile === i,
              ),
            )}
            {hint(profile === 0 ? 'Private to you · Profile cannot be switched' : audience, 'active')}
            {profile !== 0 ? text(history) : null}
            {action('Create session', () => finish(profile === 0 ? 'Private session created' : audience), true)}
          </>
        );
      case 'shift':
        return (
          <>
            {hint('Session not created', 'warning')}
            {text(
              'The workspace default changed from personal to organization. Review the new profile and audience before creating.',
            )}
            {action(
              'Review audience',
              () => {
                setProfile(3);
                go('create');
              },
              true,
            )}
          </>
        );
      case 'share':
        return (
          <>
            {label('Mini Studio · Release checklist')}
            {row('Ari Chen', 'Can interact')}
            {hint(history, 'warning')}
            {action('Share with Ari', () => finish('Ari can now interact on Mini Studio'), true)}
          </>
        );
      case 'header':
      case 'participants':
        return (
          <>
            {hint(audience, 'active')}
            {row('Here now', 'You, Priya and Ari')}
            {row('Active contributors', '4 this week · 12 members total')}
            {text(history)}
            {label('Maya · Only you, the starter, can change this')}
            {assistant ? hint('Assistant on · Idle', 'active') : hint('Assistant off', 'private')}
            {action(assistant ? 'Turn off assistant' : 'Turn on assistant', () => {
              setAssistant(!assistant);
              go(assistant ? 'off' : 'resume');
            })}
            {action('Ask once', () => go('consult'), false, !assistant)}
          </>
        );
      case 'confirm':
      case 'sheetConfirm':
        return (
          <>
            {hint('Busy · Replying to Priya', 'busy')}
            {text(
              'Maya will stop after the current action. Completed actions cannot be undone. Queued messages will be held for their authors.',
            )}
            {text('People can keep talking. Ask once will be unavailable.')}
            {action('Turn off after this action', () => go('pending'), true)}
            {action('Keep Maya on', back)}
          </>
        );
      case 'pending':
        return (
          <>
            {hint('Finishing the current action · Queue held', 'busy')}
            {action('View when stopped', () => {
              setAssistant(false);
              go('off');
            })}
          </>
        );
      case 'off':
        return (
          <>
            {text('Only people can receive messages. Ask once is unavailable.')}
            {action('Turn on assistant', () => {
              setAssistant(true);
              go('resume');
            })}
            {action('Ask once', () => go('consult'), false, true)}
            {dock(true)}
            {action('Send to people', () => finish('Sent · ' + privateNote), true, !note.trim())}
          </>
        );
      case 'resume':
        return (
          <>
            {hint('Maya is ready', 'active')}
            {text('Each author reviews their own held messages. Nothing sends automatically.')}
            {row('Your held message', draft)}
            {action('Send mine', () => finish('Sent to Maya and people'), true)}
            {action('Discard mine', () => finish('Discarded'))}
          </>
        );
      case 'busy':
      case 'destination':
        if (people)
          return (
            <>
              {hint(privateNote, 'private')}
              {text(
                'Your note stays here. Switching restores your separate assistant draft without copying notes, quotes or files.',
              )}
              {action(
                'Restore assistant draft',
                () => {
                  setPeople(false);
                  go('compose');
                },
                true,
                locked,
              )}
              {action('Keep writing', back)}
            </>
          );
        return (
          <>
            {hint('Maya · Busy replying to Priya', 'busy')}
            {text(draft)}
            {action('Queue after Priya', () => finish('Queued after Priya'), true)}
            {action("Add to Priya's reply", () => finish('Added to current turn'))}
            {action('People only', () => {
              setPeople(true);
              go('people');
            })}
            {action('+ More actions', () => go('menu'))}
            {action('Turn off Maya…', () => go('sheetConfirm'))}
          </>
        );
      case 'compose':
      case 'people':
      case 'blocked': {
        const only = people || !assistant;
        return (
          <>
            {page === 'blocked' ? (
              <>
                {hint('Waiting for your approval', 'waiting')}
                {row('Publish release notes?', 'Public project · Visible to all readers', () => go('approval'))}
              </>
            ) : (
              <>
                {row('Priya · 9:42', 'Have we checked the Android build?')}
                {row('Maya · 9:43', 'All 28 checks passed. The release notes are ready for review.')}
              </>
            )}
            <View style={s.flex} />
            {dock(only)}
            {action(
              only ? 'Send to people' : 'Send',
              () => finish(only ? privateNote : 'Sent to Maya and people'),
              true,
              !(only ? note : draft).trim(),
            )}
          </>
        );
      }
      case 'menu':
        return (
          <>
            {people ? hint(privateNote, 'private') : null}
            {menu.map((name, i) =>
              action(
                name,
                () => {
                  if (i === 2) {
                    selectMention('Summarize the release risks.');
                  } else if (i === 1) go('busy');
                  else
                    setResult(
                      ['Choose a file from this device', '', '', 'Choose a saved secret', 'Select another session'][i]!,
                    );
                },
                false,
                people && i !== 0 && i !== 2,
              ),
            )}
          </>
        );
      case 'mentions':
      case 'sheetMentions':
        return (
          <>
            {label('In this session')}
            {row('Priya Shah', 'Here now', () => selectMention('@Priya'))}
            {label('Teammates (not in room)')}
            {row('Leo Park', "Can't see this session · Mentioning never grants access · No notification sent")}
            {label('Profiles')}
            {row(
              'Reviewer',
              people || !assistant ? 'Ask once unavailable' : 'Ask once',
              people || !assistant ? undefined : () => go('consult'),
            )}
            {label('Sessions')}
            {row(
              'Build notes',
              people ? 'Text only · No access granted' : 'Shares read access with the assistant',
              () => selectMention(people ? 'Build notes' : '@Build notes'),
            )}
            {label('Files')}
            {row('release.md', 'docs/', () => selectMention('@release.md'))}
          </>
        );
      case 'timeline':
        return (
          <>
            {row('Sender not recorded', 'The build is ready.')}
            {hint(privateNote, 'private')}
            {row('Priya · 9:42', 'Please check with Ari first.')}
            <View style={s.mine}>
              {hint(privateNote, 'private')}
              {row('You · 9:44', 'Ari confirmed. We can ship.')}
              {action('Share with assistant', () => finish('Your note was shared with Maya'), true)}
            </View>
          </>
        );
      case 'approval':
      case 'paused':
        return (
          <>
            {page === 'paused' ? hint('Assistant off · Continuation held until resumed', 'warning') : null}
            {hint('Needs org owner or admin', 'waiting')}
            {row('Restricted request', 'Details hidden · You cannot approve')}
            {label('Any interacting member')}
            {row('Publish release notes?', 'release.md · Public project · Visible to all readers')}
            {action('Approve publication', () => finish(assistant ? 'Approved' : 'Approved · Continuation held'), true)}
            {action('Decline', () => finish('Publication declined'))}
          </>
        );
      case 'consult':
        return (
          <>
            {hint('Reviewer · v3 · One turn', 'private')}
            {row('Your question', 'What could block this release?')}
            {row('Included', 'This question and release.md only')}
            {text(
              'Read-only tools within Reviewer permissions. No People-only notes or memory writes. Maya stays your assistant.',
            )}
            {action('Ask Reviewer once', () => go('reply'), true)}
            {action('Cancel', () => {
              setRecovery('Cancelled');
              go('recovery');
            })}
          </>
        );
      case 'reply':
        return (
          <>
            {hint('[Consult: Reviewer · v3]', 'private')}
            {text('Confirm that the Android signing certificate is current before rollout.')}
            {action('Return to Maya', () => go('compose'))}
          </>
        );
      case 'recovery':
        return (
          <>
            {hint(recovery, 'warning')}
            {text('Nothing was sent to Maya. Partial replies stay separate.')}
            {['Interrupted', 'Cancelled', 'Unavailable', 'Pinned Cloud profile unsupported'].map((x) =>
              row(
                x,
                x.startsWith('Pinned') ? 'Ask once unavailable on this host' : '',
                () => setRecovery(x),
                recovery === x,
              ),
            )}
            {recovery === 'Interrupted' ? action('Check receipt', () => go('reply'), true) : null}
          </>
        );
      case 'handoff':
        return (
          <>
            {row('Cloud · Profile bound', 'Unavailable · Fixed at creation')}
            {row('Cloud · No profile', 'Unavailable · Shared with organization')}
            {label('Mini Studio · Unpinned')}
            {text('Only the session owner can switch. Earlier messages will be compacted into a summary for Reviewer.')}
            {action('Switch as owner', () => finish('Reviewer is now the assistant'), true)}
          </>
        );
      case 'done':
        return action('Start over', () => {
          setStack([initial]);
          setResult('');
        });
    }
  }
  return (
    <View style={s.screen}>
      {sheet ? (
        <View style={s.context}>
          {label('Release checklist')}
          {text('Acme Cloud · Mobile')}
        </View>
      ) : null}
      <View style={[s.flex, s.body, sheet && s.sheet]}>
        <View style={s.line}>
          <View style={s.flex}>
            {!sheet
              ? text(
                  ['node', 'emptyNode', 'policy', 'share'].includes(page)
                    ? 'Mini Studio'
                    : ['roster', 'hosts', 'notifications', 'home', 'empty', 'partial'].includes(page)
                      ? 'Acme'
                      : 'Acme Cloud · Mobile',
                )
              : null}
            <Text accessibilityRole="header" style={s.heading}>
              {titles[page]}
            </Text>
          </View>
          {sheet
            ? action('Close', back)
            : stack.length > 1
              ? action('Back', back)
              : page === 'compose'
                ? action('People', () => go('participants'))
                : null}
        </View>
        <ScrollView key={page} keyboardShouldPersistTaps="handled" contentContainerStyle={s.content}>
          {result ? (
            <Text accessibilityLiveRegion="polite" style={s.copy}>
              {result}
            </Text>
          ) : null}
          {content()}
        </ScrollView>
      </View>
    </View>
  );
}
const s = StyleSheet.create((t) => {
  const copy = {
    fontFamily: fontOf(t.fontFamily.sans),
    fontSize: t.fontSize.lg,
    lineHeight: t.lineHeight.lg,
    color: t.colors.text,
  };
  const title = { ...copy, fontWeight: t.fontWeight.semibold };
  return {
    screen: { flex: 1, backgroundColor: t.colors.rail },
    context: { padding: 24, gap: 6 },
    body: { paddingHorizontal: 20, paddingTop: 24, paddingBottom: 20, backgroundColor: t.colors.bg },
    sheet: { borderTopLeftRadius: 20, borderTopRightRadius: 20, backgroundColor: t.colors.panel },
    content: { flexGrow: 1, gap: 14, paddingVertical: 20 },
    flex: { flex: 1 },
    heading: { ...title, fontSize: t.fontSize['2xl'], lineHeight: t.lineHeight['2xl'] },
    title,
    label: { ...title, fontSize: t.fontSize.xl, lineHeight: t.lineHeight.xl, marginTop: 6 },
    copy,
    hint: { ...title, padding: 12, borderRadius: t.borderRadius.lg },
    active: { backgroundColor: t.colors['tint-green'] },
    busy: { backgroundColor: t.colors['tint-blue'] },
    private: { backgroundColor: t.colors['tint-violet'] },
    waiting: { backgroundColor: t.colors['tint-magenta'] },
    error: { backgroundColor: t.colors['tint-red'] },
    warning: { backgroundColor: t.colors['tint-yellow'] },
    line: { flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
    row: {
      minHeight: 48,
      paddingVertical: 10,
      borderBottomWidth: 1,
      borderColor: t.colors.border,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
    touch: { minHeight: 48, minWidth: 48 },
    mine: { marginLeft: 36, gap: 10 },
    box: { padding: 12, gap: 8, borderWidth: 1, borderColor: t.colors.border, borderRadius: t.borderRadius.lg },
  };
});
function target(initial: Scene, scheme: DesignScheme) {
  return {
    render: () => (
      <PhoneFrame scheme={scheme}>
        <Preview initial={initial} />
      </PhoneFrame>
    ),
  };
}
export const MembersWithHostActivityCounts = target('roster', 'light');
export const MembersWithHostActivityCountsDark = target('roster', 'dark');
export const MembersNodeFilterEmpty = target('emptyNode', 'light');
export const MembersNodeFilterEmptyDark = target('emptyNode', 'dark');
export const AttentionMentionsRepliesAndApprovals = target('home', 'light');
export const AttentionMentionsRepliesAndApprovalsDark = target('home', 'dark');
export const AttentionEmpty = target('empty', 'light');
export const AttentionEmptyDark = target('empty', 'dark');
export const AttentionPartialOffline = target('partial', 'light');
export const AttentionPartialOfflineDark = target('partial', 'dark');
export const GlobalNotificationSettings = target('notifications', 'light');
export const GlobalNotificationSettingsDark = target('notifications', 'dark');
export const SessionNotificationOverride = target('override', 'light');
export const SessionNotificationOverrideDark = target('override', 'dark');
export const LandingRetryableOffline = target('offline', 'light');
export const LandingRetryableOfflineDark = target('offline', 'dark');
export const LandingTerminalRevoked = target('revoked', 'light');
export const LandingTerminalRevokedDark = target('revoked', 'dark');
export const ExactMessageLanding = target('landing', 'light');
export const ExactMessageLandingDark = target('landing', 'dark');
export const CloudVsSharedNodeTenancy = target('hosts', 'light');
export const CloudVsSharedNodeTenancyDark = target('hosts', 'dark');
export const NodeSingleTeamPolicy = target('policy', 'light');
export const NodeSingleTeamPolicyDark = target('policy', 'dark');
export const RenewSession = target('renew', 'light');
export const RenewSessionDark = target('renew', 'dark');
export const ViewOnlyOutbox = target('held', 'light');
export const ViewOnlyOutboxDark = target('held', 'dark');
export const AccessRevoked = target('revoked', 'light');
export const AccessRevokedDark = target('revoked', 'dark');
export const ReceiptRecovery = target('receipt', 'light');
export const ReceiptRecoveryDark = target('receipt', 'dark');
export const SharedCloudTenancyAndAssistantOff = target('rail', 'light');
export const SharedCloudTenancyAndAssistantOffDark = target('rail', 'dark');
export const TeammateActivityFilter = target('filter', 'light');
export const TeammateActivityFilterDark = target('filter', 'dark');
export const CloudCreateAudiencePreview = target('create', 'light');
export const CloudCreateAudiencePreviewDark = target('create', 'dark');
export const CloudCreateAudienceShiftedError = target('shift', 'light');
export const CloudCreateAudienceShiftedErrorDark = target('shift', 'dark');
export const NodeShareWithHistoryDisclosure = target('share', 'light');
export const NodeShareWithHistoryDisclosureDark = target('share', 'dark');
export const HeaderSharedCloudContext = target('header', 'light');
export const HeaderSharedCloudContextDark = target('header', 'dark');
export const AssistantTurnOffBusyModal = target('confirm', 'light');
export const AssistantTurnOffBusyModalDark = target('confirm', 'dark');
export const AssistantTurningOffBanner = target('pending', 'light');
export const AssistantTurningOffBannerDark = target('pending', 'dark');
export const AssistantOffBanner = target('off', 'light');
export const AssistantOffBannerDark = target('off', 'dark');
export const AssistantOnHeldQueueBanner = target('resume', 'light');
export const AssistantOnHeldQueueBannerDark = target('resume', 'dark');
export const ElegantQuietPlusAndDestination = target('compose', 'light');
export const ElegantQuietPlusAndDestinationDark = target('compose', 'dark');
export const ComposerBusyArbitration = target('busy', 'light');
export const ComposerBusyArbitrationDark = target('busy', 'dark');
export const ComposerBlockingApprovalPeopleDock = target('blocked', 'light');
export const ComposerBlockingApprovalPeopleDockDark = target('blocked', 'dark');
export const ComposerPeopleOnly = target('people', 'light');
export const ComposerPeopleOnlyDark = target('people', 'dark');
export const ComposerMenu = target('menu', 'light');
export const ComposerMenuDark = target('menu', 'dark');
export const ComposerMentions = target('mentions', 'light');
export const ComposerMentionsDark = target('mentions', 'dark');
export const PeopleOnlyAndAuthorShare = target('timeline', 'light');
export const PeopleOnlyAndAuthorShareDark = target('timeline', 'dark');
export const OwnerOnlyVsOrdinaryApproval = target('approval', 'light');
export const OwnerOnlyVsOrdinaryApprovalDark = target('approval', 'dark');
export const ApprovalHeldWhileAssistantOff = target('paused', 'light');
export const ApprovalHeldWhileAssistantOffDark = target('paused', 'dark');
export const ConsultPreviewAndReply = target('consult', 'light');
export const ConsultPreviewAndReplyDark = target('consult', 'dark');
export const ConsultRecoveryStates = target('recovery', 'light');
export const ConsultRecoveryStatesDark = target('recovery', 'dark');
export const HandoffCloudDisabledVsNodeOwner = target('handoff', 'light');
export const HandoffCloudDisabledVsNodeOwnerDark = target('handoff', 'dark');
export const SheetDestinationAndActions = target('destination', 'light');
export const SheetDestinationAndActionsDark = target('destination', 'dark');
export const SheetGroupedMentions = target('sheetMentions', 'light');
export const SheetGroupedMentionsDark = target('sheetMentions', 'dark');
export const SheetParticipantsAndAssistant = target('participants', 'light');
export const SheetParticipantsAndAssistantDark = target('participants', 'dark');
export const SheetBusyTurnOff = target('sheetConfirm', 'light');
export const SheetBusyTurnOffDark = target('sheetConfirm', 'dark');
