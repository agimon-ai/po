import { Badge, Button, EmptyState, fontOf, Input } from '@agimon-ai/po-native-components';
import { type ComponentRef, useRef, useState } from 'react';
import { Image, ScrollView, Text, type TextInput, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import body from '../../../po-template-elegant/src/extensions/(frontend)/template/_components/moth-body.png';
import face from '../../../po-template-elegant/src/extensions/(frontend)/template/_components/moth-face.png';
import { type DesignScheme, PhoneFrame } from './designFrame';

export const meta = { title: 'Native/Design/Elegant attention', tags: ['style-system', 'mockup', 'native'] };
// The style-system story index requires the CSF default export to discover this title.
export default meta;
// Local fixtures only. Working is the settled frame after 400ms. All cues are static,
// including in reduced motion. Reading order follows the controls from header to dock.
type Scene =
  | 'welcome'
  | 'inline'
  | 'away'
  | 'unanchored'
  | 'approval'
  | 'deferred'
  | 'revised'
  | 'offline'
  | 'working'
  | 'ready'
  | 'blocked'
  | 'done';
type Fixture = { initial: Scene; guard?: boolean; translated?: boolean; keyboard?: boolean; large?: boolean };

function Session({ initial, guard, translated, keyboard }: Fixture) {
  const examples = translated
    ? ['Giúp tôi lên kế hoạch cho cuối tuần', 'Gợi ý món ăn tối cho gia đình']
    : ['Plan a day trip by train', 'Help me plan dinner'];
  const [scene, setScene] = useState(initial);
  const [draft, setDraft] = useState(guard ? 'I need to be home by six.' : '');
  const [replacement, setReplacement] = useState(guard ? examples[0] : undefined);
  const composer = useRef<ComponentRef<typeof TextInput>>(null);
  const [place, setPlace] = useState('Kiama');
  const [notes, setNotes] = useState('Somewhere near the water');
  const [outcome, setOutcome] = useState('');
  const activity = scene === 'away' || scene === 'unanchored' || scene === 'deferred';
  const prompt = scene === 'approval' || scene === 'revised' || scene === 'offline';
  const question = scene === 'inline' || scene === 'unanchored';
  const welcome = scene === 'welcome';
  const offline = scene === 'offline';
  const revised = initial === 'revised';
  function insert(text: string) {
    setDraft(text);
    setReplacement(undefined);
    composer.current?.focus();
  }
  function finish(message: string) {
    setOutcome(message);
    setScene('done');
  }
  return (
    <View style={s.screen}>
      <View style={s.row}>
        <Text accessibilityRole="header" style={[s.heading, s.flex]}>
          {activity ? 'Activity' : welcome ? 'Moth' : 'Saturday by train'}
        </Text>
        {activity || prompt || question ? <Badge>1 waiting</Badge> : null}
      </View>
      <ScrollView key={scene} style={s.flex} keyboardShouldPersistTaps="handled" contentContainerStyle={s.content}>
        {welcome ? (
          <View style={s.stack}>
            <Image source={typeof body === 'string' ? { uri: body } : body} resizeMode="contain" style={s.body} />
            <EmptyState
              surface="plain"
              title={translated ? 'Tôi có thể giúp gì cho bạn?' : 'What can I help with?'}
              description={
                translated
                  ? 'Chọn một gợi ý để chỉnh sửa trước khi gửi hoặc viết yêu cầu của riêng bạn.'
                  : 'Choose an idea to edit, or write your own.'
              }
            />
            {examples.map((text) => (
              <Button key={text} size="card" onPress={() => (draft.trim() ? setReplacement(text) : insert(text))}>
                {text}
              </Button>
            ))}
            {replacement ? (
              <View style={s.card}>
                <Text style={s.title}>Replace your draft with this example?</Text>
                <Text style={s.copy}>{replacement}</Text>
                <View style={s.row}>
                  <Button size="card" onPress={() => insert(draft)}>
                    Keep writing
                  </Button>
                  <Button size="card" onPress={() => insert(replacement)}>
                    Use example
                  </Button>
                </View>
              </View>
            ) : null}
          </View>
        ) : null}
        {!activity && !welcome && !keyboard ? (
          <Text style={s.request}>Plan a Saturday trip from Sydney by train.</Text>
        ) : null}
        {!welcome && !activity ? (
          <View style={s.row}>
            <Image source={typeof face === 'string' ? { uri: face } : face} resizeMode="contain" style={s.face} />
            <Text style={s.title}>Moth</Text>
          </View>
        ) : null}
        {scene === 'inline' && !keyboard ? (
          <Text style={s.copy}>Both towns have direct trains. I’ll check the timetable once you choose.</Text>
        ) : null}
        {question ? (
          <View style={s.card}>
            <Text style={s.title}>Which trip sounds better?</Text>
            <View style={s.row}>
              {['Kiama', 'Newcastle'].map((name) => (
                <Button
                  key={name}
                  size="card"
                  accessibilityState={{ selected: place === name }}
                  onPress={() => setPlace(name)}
                >
                  {place === name ? '✓ ' + name : name}
                </Button>
              ))}
            </View>
            <Input
              style={s.field}
              accessibilityLabel="Another destination"
              placeholder="Or type another destination"
              value={['Kiama', 'Newcastle'].includes(place) ? '' : place}
              onChangeText={setPlace}
            />
            <Text style={s.dim}>Notes (optional)</Text>
            <Input style={s.field} accessibilityLabel="Notes" value={notes} onChangeText={setNotes} />
            <Button
              size="card"
              variant="primary"
              disabled={!place.trim()}
              onPress={() => finish('Answer sent: ' + place)}
            >
              Send answer
            </Button>
          </View>
        ) : null}
        {scene === 'away' ? (
          <View style={s.card}>
            <Text style={s.dim}>Question from Moth</Text>
            <Text style={s.title}>Which trip sounds better?</Text>
            <Text style={s.copy}>Draft: {place}</Text>
            <Button size="card" variant="primary" onPress={() => setScene('inline')}>
              Return to question
            </Button>
          </View>
        ) : null}
        {scene === 'deferred' ? (
          <View style={s.card}>
            <Text style={s.dim}>Waiting for approval</Text>
            <Text style={s.title}>Send the Kiama itinerary to Mira?</Text>
            <Button size="card" variant="primary" onPress={() => setScene(revised ? 'revised' : 'approval')}>
              Review
            </Button>
          </View>
        ) : null}
        {activity ? (
          <View style={s.stack}>
            <Text style={s.heading}>Tasks</Text>
            <Text style={s.copy}>Check Saturday train times</Text>
            <Text style={s.dim}>Compare walking routes from the station</Text>
          </View>
        ) : null}
        {prompt ? (
          <Text style={s.copy}>
            I’ve drafted the itinerary. You can keep chatting while you decide whether to share it.
          </Text>
        ) : null}
        {scene === 'working' ? (
          <Text accessibilityLiveRegion="polite" style={s.copy}>
            Checking Saturday trains back from Kiama before 6 pm…
          </Text>
        ) : null}
        {scene === 'ready' ? (
          <View style={s.stack}>
            <Text style={s.heading}>Take the 8:25 train to Kiama</Text>
            <Text style={s.copy}>
              Walk from the station to the harbour, stop for lunch and follow the coast to the lighthouse.
            </Text>
            <Text style={s.copy}>The 3:10 train gets you back to Sydney by 5:30.</Text>
          </View>
        ) : null}
        {scene === 'blocked' ? (
          <View style={s.card}>
            <Text style={s.title}>I couldn’t check the return train</Text>
            <Text style={s.copy}>The timetable didn’t load. Your trip plan is still here.</Text>
            <Button size="card" variant="primary" onPress={() => setScene('working')}>
              Try again
            </Button>
          </View>
        ) : null}
        {scene === 'done' ? (
          <Text accessibilityLiveRegion="polite" style={s.copy}>
            {outcome}
          </Text>
        ) : null}
      </ScrollView>
      {prompt ? (
        <View style={s.card}>
          {revised ? <Text style={s.dim}>Updated departure time · Review again</Text> : null}
          <Text style={s.title}>Send the Kiama itinerary to Mira?</Text>
          <Text style={s.copy}>Mira will get one email at mira@example.com. Your chat stays private.</Text>
          <View style={s.preview}>
            <Text style={s.title}>Saturday in Kiama</Text>
            <Text style={s.copy}>Meet at Central at {revised ? '8:15' : '8:00'} am. We’ll be back by 5:30 pm.</Text>
          </View>
          {offline ? <Text style={s.title}>Offline · Reconnect to decide. Nothing was sent.</Text> : null}
          <View style={s.row}>
            <Button size="card" variant="primary" disabled={offline} onPress={() => finish('Approved in preview')}>
              Approve
            </Button>
            <Button size="card" disabled={offline} onPress={() => finish('Rejected in preview')}>
              Reject
            </Button>
            <Button size="card" variant="ghost" onPress={() => setScene('deferred')}>
              Later
            </Button>
          </View>
        </View>
      ) : null}
      {!activity ? (
        <View style={s.row}>
          <Input
            ref={composer}
            accessibilityLabel={translated ? 'Tin nhắn' : 'Message'}
            style={[s.flex, s.field]}
            placeholder={translated ? 'Nhắn cho Moth' : 'Message Moth'}
            value={draft}
            onChangeText={setDraft}
          />
          <Button
            size="card"
            disabled={!draft.trim() || offline}
            onPress={() => {
              setDraft('');
              setReplacement(undefined);
              if (welcome) setScene('working');
            }}
          >
            {translated ? 'Gửi' : 'Send'}
          </Button>
        </View>
      ) : null}
      {keyboard ? (
        <View accessible={false} accessibilityElementsHidden style={s.keyboard}>
          {[
            'Q W E R T Y U I O P',
            'A S D F G H J K L',
            '⇧  Z X C V B N M  ⌫',
            '123            space            return',
          ].map((row) => (
            <Text key={row} style={s.keys}>
              {row}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const s = StyleSheet.create((t) => {
  const copy = {
    fontFamily: fontOf(t.fontFamily.sans),
    fontSize: t.fontSize.lg,
    lineHeight: t.lineHeightRelaxed.lg,
    color: t.colors.text,
  };
  const title = { ...copy, fontWeight: t.fontWeight.semibold };
  const stack = { gap: t.spacing(3) };
  return {
    flex: { flex: 1 },
    screen: {
      ...stack,
      flex: 1,
      backgroundColor: t.colors.bg,
      paddingHorizontal: t.spacing(4),
      paddingTop: 60,
      paddingBottom: 34,
    },
    row: { flexDirection: 'row', alignItems: 'center', gap: t.spacing(2) },
    stack,
    content: { gap: t.spacing(4), paddingVertical: t.spacing(2) },
    heading: { ...title, fontSize: t.fontSize.xl, lineHeight: t.lineHeight.xl },
    title,
    copy,
    dim: { ...copy, color: t.colors.dim, fontSize: t.fontSize.base },
    request: {
      ...copy,
      alignSelf: 'flex-end',
      padding: t.spacing(3),
      borderRadius: t.borderRadius.lg,
      backgroundColor: t.colors.rail,
    },
    card: {
      gap: t.spacing(2),
      padding: t.spacing(4),
      borderRadius: t.borderRadius.lg,
      borderWidth: 1,
      borderColor: t.colors.border,
    },
    preview: { padding: t.spacing(3), backgroundColor: t.colors.rail, borderRadius: t.borderRadius.md },
    body: { width: 148, height: 148, alignSelf: 'center' },
    face: { width: 40, height: 40 },
    field: { minHeight: 44 },
    keyboard: {
      marginHorizontal: -t.spacing(4),
      height: 260,
      justifyContent: 'space-evenly',
      backgroundColor: t.colors.rail,
    },
    keys: { ...copy, textAlign: 'center', letterSpacing: 3 },
  };
});

function target(scheme: DesignScheme, fixture: Fixture) {
  return {
    render: () => (
      <PhoneFrame width={393} scheme={scheme} fontScale={fixture.large ? 1.25 : undefined}>
        <Session {...fixture} />
      </PhoneFrame>
    ),
  };
}
export const WelcomeLight = target('light', { initial: 'welcome' });
export const WelcomeDark = target('dark', { initial: 'welcome' });
export const DraftGuardLight = target('light', { initial: 'welcome', guard: true });
export const DraftGuardDark = target('dark', { initial: 'welcome', guard: true });
export const LongTranslationLight = target('light', { initial: 'welcome', translated: true, large: true });
export const LongTranslationDark = target('dark', { initial: 'welcome', translated: true, large: true });
export const InlineQuestionLight = target('light', { initial: 'inline' });
export const InlineQuestionDark = target('dark', { initial: 'inline' });
export const QuestionKeyboardLight = target('light', { initial: 'inline', keyboard: true });
export const QuestionKeyboardDark = target('dark', { initial: 'inline', keyboard: true });
export const QuestionAwayLight = target('light', { initial: 'away' });
export const QuestionAwayDark = target('dark', { initial: 'away' });
export const UnanchoredLight = target('light', { initial: 'unanchored' });
export const UnanchoredDark = target('dark', { initial: 'unanchored' });
export const ApprovalPromptLight = target('light', { initial: 'approval' });
export const ApprovalPromptDark = target('dark', { initial: 'approval' });
export const DeferredApprovalLight = target('light', { initial: 'deferred' });
export const DeferredApprovalDark = target('dark', { initial: 'deferred' });
export const ChangedRevisionLight = target('light', { initial: 'revised' });
export const ChangedRevisionDark = target('dark', { initial: 'revised' });
export const OfflineApprovalLight = target('light', { initial: 'offline' });
export const OfflineApprovalDark = target('dark', { initial: 'offline' });
export const WorkingLight = target('light', { initial: 'working' });
export const WorkingDark = target('dark', { initial: 'working' });
export const ReadyLight = target('light', { initial: 'ready' });
export const ReadyDark = target('dark', { initial: 'ready' });
export const BlockedLight = target('light', { initial: 'blocked' });
export const BlockedDark = target('dark', { initial: 'blocked' });
