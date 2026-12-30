/*
 * Design target: the composer's session options as one bottom sheet. The cockpit's selection bar
 * (preset, profile, domains, modes, model and thinking) becomes a menu; choosing a menu
 * item keeps the sheet open and shows that item's options in place. Mockup only.
 * Render wide: `--width 1650 --height 908`.
 */
import {
  ArrowRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  fontOf,
  PlusIcon,
  PoNativeProvider,
  SendIcon,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { SessionOverview } from '../components/SessionChoicesView';

type Scheme = 'light' | 'dark';

const MENU: readonly { label: string; value: string; mono?: boolean; readOnly?: boolean }[] = [
  { label: 'Preset', value: 'Copilot' },
  { label: 'Profile', value: 'ponytail' },
  { label: 'Domains', value: 'development, testing' },
  { label: 'Model', value: 'gpt-6.1-sol', mono: true },
  { label: 'Thinking', value: 'medium' },
];

function Conversation({ dimmed = false, tap = false }: { dimmed?: boolean; tap?: boolean }) {
  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <Text style={styles.headerTitle}>rail redesign</Text>
        <Text style={styles.meta}>done · waiting for you</Text>
      </View>
      <View style={styles.transcript}>
        <View style={styles.bubble}>
          <Text style={styles.prose}>use a faster model for this one</Text>
        </View>
      </View>
      <View style={styles.dock}>
        <View style={styles.composer}>
          <Text style={styles.placeholder}>Ask anything · / commands · @ files</Text>
        </View>
        <View style={styles.row}>
          <View style={styles.iconButton}>
            <PlusIcon size={18} color="dim" />
          </View>
          <View style={tap ? styles.tap : undefined}>
            <View style={styles.options}>
              <Text style={styles.optionsMode}>Copilot</Text>
              <ChevronDownIcon size={12} color="green" />
            </View>
          </View>
          <View style={styles.flex} />
          <View style={styles.send}>
            <SendIcon size={14} color="on-selected" />
            <Text style={styles.sendText}>Send</Text>
          </View>
        </View>
      </View>
      {dimmed ? <View style={styles.scrim} /> : null}
    </View>
  );
}

function Sheet({
  title,
  back,
  header,
  children,
}: {
  title: string;
  back?: boolean;
  /** Sits above the list card, like SessionChoicesView's header. */
  header?: ReactNode;
  children: ReactNode;
}) {
  return (
    <View style={styles.sheet}>
      <View style={styles.grabber} />
      <View style={styles.sheetHead}>
        <View style={[styles.backButton, !back && styles.hidden]}>
          <View style={styles.flip}>
            <ChevronRightIcon size={18} color="hi" />
          </View>
        </View>
        <Text style={styles.sheetTitle}>{title}</Text>
        <View style={[styles.backButton, styles.hidden]} />
      </View>
      {header ? <View style={styles.sheetHeader}>{header}</View> : null}
      <View style={styles.list}>{children}</View>
    </View>
  );
}

function MenuSheet() {
  return (
    <Sheet title="Session options">
      <SessionOverview
        contextPercent={41}
        cost={5.71}
        onToggle={() => {}}
        modes={[
          { key: 'voice-auto', label: 'Voice', on: false },
          { key: 'plan', label: 'Plan', on: false },
          { key: 'help', label: 'Help', on: true, hint: '60 Help skills, 2 diagnostic tools' },
          { key: 'goal', label: 'Goal', on: false },
        ]}
      />
      {MENU.map((item, index) => (
        <View
          key={item.label}
          style={[styles.item, index > 0 && styles.divider, item.label === 'Model' && styles.tapRow]}
        >
          <Text style={styles.itemLabel}>{item.label}</Text>
          <Text style={item.mono ? styles.valueMono : styles.value} numberOfLines={1}>
            {item.value}
          </Text>
          {item.readOnly ? null : <ChevronRightIcon size={16} color="faint" />}
        </View>
      ))}
    </Sheet>
  );
}

function OptionList({
  title,
  prompt,
  options,
}: {
  title: string;
  /** The session's question above its choices, such as a mode's "Activate: Flavor". */
  prompt?: string;
  options: readonly { label: string; on: boolean; hint?: string }[];
}) {
  return (
    <Sheet title={title} back header={prompt ? <Text style={styles.meta}>{prompt}</Text> : undefined}>
      {options.map((option, index) => (
        <View key={option.label} style={[styles.item, index > 0 && styles.divider]}>
          <View style={styles.flex}>
            <Text style={styles.optionLabel(option.on)}>{option.label}</Text>
            {option.hint ? <Text style={styles.meta}>{option.hint}</Text> : null}
          </View>
          {option.on ? <CheckIcon size={18} color="green" /> : null}
        </View>
      ))}
    </Sheet>
  );
}

const STEPS: readonly { title: string; caption: string; screen: ReactNode }[] = [
  {
    title: '1. Tap the options button',
    caption: 'It shows the mode. + and Send sit beside it, outside the text box. Context and cost live in the sheet.',
    screen: <Conversation tap />,
  },
  {
    title: '2. One sheet for every option',
    caption: 'Each row shows its current value.',
    screen: (
      <>
        <Conversation dimmed />
        <MenuSheet />
      </>
    ),
  },
  {
    title: '3. Choose a row, the sheet stays',
    caption: 'Its options replace the menu in place. The back chevron returns to the menu.',
    screen: (
      <>
        <Conversation dimmed />
        <OptionList
          title="Model"
          options={[
            { label: 'gpt-6.1-sol', on: true, hint: 'Current' },
            { label: 'gpt-5.3-codex-spark', on: false, hint: 'Faster' },
            { label: 'claude-opus-5-5', on: false },
            { label: 'claude-sonnet-5', on: false },
          ]}
        />
      </>
    ),
  },
  {
    title: '4. Some rows take several',
    caption: 'Modes switch inline. Domains allow several choices; single choices close back to the menu.',
    screen: (
      <>
        <Conversation dimmed />
        <OptionList
          title="Domains"
          options={[
            { label: 'Development', on: true },
            { label: 'Testing', on: true },
            { label: 'Design', on: false },
          ]}
        />
      </>
    ),
  },
  {
    title: '5. A mode that asks answers here',
    caption:
      'Plan asks for its flavor. The question opens in place, never behind the sheet; answering returns to the menu.',
    screen: (
      <>
        <Conversation dimmed />
        <OptionList
          title="Plan"
          prompt="Activate: Flavor"
          options={[
            { label: 'Normal', on: false },
            { label: 'Security review', on: false },
          ]}
        />
      </>
    ),
  },
];

function Flow({ scheme }: { scheme: Scheme }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.strip}>
        {STEPS.map((step, index) => (
          <View key={step.title} style={styles.stepRow}>
            <View style={styles.step}>
              <Text style={styles.stepTitle}>{step.title}</Text>
              <Text style={styles.stepCaption}>{step.caption}</Text>
              <View style={styles.phone}>{step.screen}</View>
            </View>
            {index < STEPS.length - 1 ? (
              <View style={styles.arrow}>
                <ArrowRightIcon size={24} color="faint" />
              </View>
            ) : null}
          </View>
        ))}
      </View>
    </PoNativeProvider>
  );
}

export const meta = {
  title: 'Native/Design/Composer options',
  component: Flow,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <Flow scheme="light" /> };
export const Dark = { render: () => <Flow scheme="dark" /> };

const PHONE_WIDTH = 360;
const PHONE_HEIGHT = 760;

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    flex: { flex: 1 },
    hidden: { opacity: 0 },
    flip: { transform: [{ rotate: '180deg' }] },
    row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    strip: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      padding: theme.spacing(8),
      backgroundColor: theme.colors.deep,
    },
    stepRow: { flexDirection: 'row', alignItems: 'center' },
    step: { width: PHONE_WIDTH, gap: theme.spacing(2) },
    stepTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    stepCaption: { ...text('sm', theme.colors.dim), minHeight: 40, lineHeight: theme.lineHeightRelaxed.sm },
    arrow: { width: 48, alignItems: 'center', paddingTop: 80 },
    phone: {
      width: PHONE_WIDTH,
      height: PHONE_HEIGHT,
      marginTop: theme.spacing(2),
      borderRadius: 40,
      borderWidth: 6,
      borderColor: theme.colors.border,
      overflow: 'hidden',
    },
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    header: {
      alignItems: 'center',
      paddingTop: theme.spacing(9),
      paddingBottom: theme.spacing(3),
      backgroundColor: theme.colors.rail,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    headerTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    meta: text('sm', theme.colors.dim),
    transcript: { flex: 1, padding: theme.spacing(4) },
    bubble: {
      alignSelf: 'flex-end',
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
      borderRadius: 18,
      borderBottomRightRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.rail,
    },
    prose: text('lg', theme.colors.text),
    dock: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(3), paddingBottom: theme.spacing(7) },
    composer: {
      minHeight: 52,
      justifyContent: 'center',
      paddingHorizontal: theme.spacing(4),
      borderRadius: 22,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    placeholder: text('lg', theme.colors.dim),
    iconButton: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
    tap: { borderRadius: 20, borderWidth: 2, borderColor: theme.colors.green, padding: 2 },
    options: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      height: 32,
      paddingHorizontal: theme.spacing(3),
      borderRadius: 16,
      backgroundColor: theme.colors['tint-green'],
    },
    optionsMode: { ...text('base', theme.colors.green), fontWeight: theme.fontWeight.semibold },
    send: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(1.5),
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.green,
    },
    sendText: { ...text('base', theme.colors['on-selected']), fontWeight: theme.fontWeight.semibold },
    scrim: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.35)' },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      paddingBottom: theme.spacing(8),
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      backgroundColor: theme.colors.bg,
    },
    grabber: {
      alignSelf: 'center',
      width: 36,
      height: 5,
      borderRadius: 3,
      marginTop: theme.spacing(2),
      backgroundColor: theme.colors.border,
    },
    sheetHead: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: theme.spacing(3),
      paddingTop: theme.spacing(2),
      paddingBottom: theme.spacing(2),
    },
    backButton: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
    sheetTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flex: 1, textAlign: 'center' },
    sheetHeader: { paddingHorizontal: theme.spacing(4), paddingBottom: theme.spacing(2) },
    list: {
      marginHorizontal: theme.spacing(4),
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      overflow: 'hidden',
    },
    item: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      minHeight: 48,
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
    },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
    tapRow: { backgroundColor: theme.colors['tint-green'] },
    itemLabel: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium, flex: 1 },
    value: { ...text('base', theme.colors.dim), maxWidth: 150 },
    valueMono: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono) },
    optionLabel: (on: boolean) => ({
      ...text('base', on ? theme.colors.hi : theme.colors.text),
      fontWeight: on ? theme.fontWeight.semibold : theme.fontWeight.regular,
    }),
  };
});
