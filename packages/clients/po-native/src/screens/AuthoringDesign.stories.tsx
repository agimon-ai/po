/*
 * Design target for authoring on the phone, matching the cockpit's "Authoring design": the canvas takes
 * the whole screen instead of sharing it with the composer. "Ask Po" in the canvas tool bar opens the
 * conversation as a sheet at a medium detent, so the canvas stays in view above it. The footer keeps a
 * one-line field for commenting on the file without marking it; Review & send joins it once there are marks.
 * A text document works the same way: the reading page fills the screen and the footer field opens the sheet.
 * Mockup only: nothing here is wired, and runtime code never imports it.
 */
import {
  AnnotationSurface,
  BoxIcon,
  Button,
  ChevronRightIcon,
  CloseIcon,
  EditIcon,
  FileIcon,
  fontOf,
  HandIcon,
  type IconProps,
  ImageIcon,
  KebabIcon,
  MessageIcon,
  PinIcon,
  RedoIcon,
  UndoIcon,
} from '@agimon-ai/po-native-components';
import { Composer, type TimelineEntry, TimelineItem } from '@agimon-ai/po-native-dashboard';
import type { ComponentType } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type DesignScheme, PhoneFrame } from './designFrame';

const FILE = 'landing-hero.png';
const TEXT_FILE = 'release-notes.md';

type Kind = 'image' | 'text';

const MARKS = [
  { id: 'm1', x: 0.5, y: 0.2, label: '1', description: 'Shorten the headline to one line.' },
  { id: 'm2', x: 0.2, y: 0.46, label: '2', description: 'Make the button say "Start free".' },
];

const USER: TimelineEntry = { id: 'u1', role: 'user', text: 'Tighten the hero. Marks 1 and 2 have the detail.' };

/** A settled run: the tool call folds into the settled line, so the reply fits above the composer. */
const DONE: readonly TimelineEntry[] = [
  USER,
  {
    id: 'a1',
    role: 'assistant',
    text: 'Done. The headline is one line and the button says "Start free". The original is unchanged.',
    author: { name: 'Ponytail', initials: 'PO' },
  },
  { id: 's1', role: 'settled', text: '', tools: 1 },
];

const RUNNING: readonly TimelineEntry[] = [
  USER,
  { id: 't1', role: 'tools', text: '', calls: [{ id: 'c1', role: 'tool', text: '', toolName: 'edit' }] },
];

/** The authoring header as po-author draws it on the phone: back, the file, and what is marked. */
function Header({ marked, kind }: { marked: boolean; kind: Kind }) {
  return (
    <View style={styles.header}>
      <View style={styles.back}>
        <View style={styles.flip}>
          <ChevronRightIcon size={20} color="hi" accessibilityLabel="Back" />
        </View>
      </View>
      <View style={styles.headerText}>
        <Text style={styles.title} numberOfLines={1}>
          {kind === 'text' ? TEXT_FILE : FILE}
        </Text>
        <Text style={styles.subtitle} numberOfLines={1}>
          {kind === 'text' ? 'Markdown · 48 lines' : marked ? 'Image · 2 marks, not sent' : 'Image · no marks'}
        </Text>
      </View>
    </View>
  );
}

/** A text document's reading page, filling the screen now that the composer has moved into the sheet. */
function TextPage() {
  return (
    <ScrollView style={styles.flex} contentContainerStyle={styles.reading}>
      <Text style={styles.docTitle}>Release notes</Text>
      <Text style={styles.docHeading}>What changed</Text>
      <Text style={styles.docBody}>
        Authoring keeps the conversation beside the canvas. The page gets the whole screen, and Po is one tap away.
      </Text>
      <Text style={styles.docHeading}>Fixed</Text>
      <Text style={styles.docBody}>Long session names wrap onto two lines instead of cutting off mid-word.</Text>
      <Text style={styles.docBody}>The status line keeps to one row on narrow phones.</Text>
    </ScrollView>
  );
}

/** A stand-in page for the image, drawn in theme colours, with the person's marks on it. */
function Canvas({ marked }: { marked: boolean }) {
  return (
    <View style={styles.canvas}>
      <AnnotationSurface accessibilityLabel={FILE} marks={marked ? MARKS : []} style={styles.surface}>
        <View style={styles.page}>
          <View style={styles.pageTop}>
            <View style={styles.logo} />
            <View style={styles.nav} />
          </View>
          <View style={styles.headline} />
          <View style={[styles.headline, styles.headlineShort]} />
          <View style={styles.copy} />
          <View style={[styles.copy, styles.copyShort]} />
          <View style={styles.cta} />
          <View style={styles.hero}>
            <View style={styles.heroMark} />
          </View>
        </View>
      </AnnotationSurface>
    </View>
  );
}

function Slot({
  label,
  Icon,
  selected = false,
  dim = false,
}: {
  label: string;
  Icon: ComponentType<IconProps>;
  selected?: boolean;
  dim?: boolean;
}) {
  return (
    <Button
      size="card"
      variant="ghost"
      style={[styles.tool, selected && styles.selected]}
      accessibilityLabel={label === 'Ask Po' ? 'Open the conversation' : `${label} tool`}
      accessibilityState={{ selected, disabled: dim }}
      disabled={dim}
    >
      <Icon size={22} color={selected ? 'green' : undefined} />
      <Text style={[styles.toolLabel, selected && styles.toolLabelSelected]} numberOfLines={1}>
        {label}
      </Text>
    </Button>
  );
}

/** po-author's canvas bar, with "Ask Po" after a divider at the thumb's end. */
function Toolkit() {
  return (
    <View style={styles.bar}>
      <Slot label="Move" Icon={HandIcon} selected />
      <Slot label="Pin" Icon={PinIcon} />
      <Slot label="Box" Icon={BoxIcon} />
      <Slot label="Draw" Icon={EditIcon} />
      <View style={styles.divider} />
      <Slot label="Undo" Icon={UndoIcon} dim />
      <Slot label="Redo" Icon={RedoIcon} dim />
      <Slot label="More" Icon={KebabIcon} />
      <View style={styles.divider} />
      <Slot label="Ask Po" Icon={MessageIcon} />
    </View>
  );
}

/**
 * Comment without marking: the field opens the conversation with the keyboard up and the file attached.
 * Review & send appears only once there are marks to explain.
 */
function Footer({ marked, kind }: { marked: boolean; kind: Kind }) {
  const file = kind === 'text' ? TEXT_FILE : FILE;
  return (
    <View style={styles.footer}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Ask Po about ${file}`}
        accessibilityHint="Opens the conversation with this file attached"
        style={styles.field}
      >
        <Text style={styles.placeholder} numberOfLines={1}>
          {kind === 'text' ? 'Ask Po about this document' : 'Ask Po about this image'}
        </Text>
      </Pressable>
      {marked ? (
        <Button variant="primary" size="md">
          Review & send
        </Button>
      ) : null}
    </View>
  );
}

/** The conversation at a medium detent; the canvas above stays undimmed and live. */
function ConversationSheet({ running, kind }: { running: boolean; kind: Kind }) {
  return (
    <View style={styles.sheet}>
      <View style={styles.grabber} />
      <View style={styles.sheetHead}>
        <Text style={styles.sheetTitle}>Conversation</Text>
        <Button variant="ghost" size="icon-md" accessibilityLabel="Close the conversation">
          <CloseIcon size={16} color="dim" />
        </Button>
      </View>
      <ScrollView style={styles.flex} contentContainerStyle={styles.transcript}>
        {(running ? RUNNING : DONE).map((entry) => (
          <TimelineItem key={entry.id} entry={entry} />
        ))}
      </ScrollView>
      <View style={styles.dock}>
        {/* Says what the message carries, since the composer no longer sits on the file it is about. */}
        <View style={styles.about}>
          {kind === 'text' ? <FileIcon size={14} color="dim" /> : <ImageIcon size={14} color="dim" />}
          <Text style={styles.aboutText} numberOfLines={1}>
            About {kind === 'text' ? TEXT_FILE : FILE}
          </Text>
        </View>
        <Composer
          quiet
          onSend={() => undefined}
          initialText={running ? 'Also try a darker button' : ''}
          running={running}
          onAbort={() => undefined}
        />
      </View>
    </View>
  );
}

function Authoring({
  scheme,
  marked = true,
  sheet = false,
  running = false,
  kind = 'image',
}: {
  scheme?: DesignScheme;
  marked?: boolean;
  sheet?: boolean;
  running?: boolean;
  kind?: Kind;
}) {
  const hasMarks = marked && kind === 'image';
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <Header marked={hasMarks} kind={kind} />
        {kind === 'text' ? <TextPage /> : <Canvas marked={hasMarks} />}
        <View style={styles.tools}>
          {kind === 'image' ? <Toolkit /> : null}
          <Footer marked={hasMarks} kind={kind} />
        </View>
        {sheet ? <ConversationSheet running={running} kind={kind} /> : null}
      </View>
    </PhoneFrame>
  );
}

export const meta = {
  title: 'Native/Design/Authoring',
  component: Authoring,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
/** Two marks: the comment field and Review & send share the footer. */
export const Playground = { render: () => <Authoring scheme="dark" /> };
export const Light = { render: () => <Authoring scheme="light" /> };
/** No marks: the comment field alone, for asking Po to fix the file directly. */
export const NoMarks = { render: () => <Authoring marked={false} scheme="dark" /> };
export const NoMarksLight = { render: () => <Authoring marked={false} scheme="light" /> };
/** Opened from either entry: the conversation below, the marked canvas still in view. */
export const Sheet = { render: () => <Authoring sheet scheme="dark" /> };
export const SheetLight = { render: () => <Authoring sheet scheme="light" /> };
/** Po editing while the sheet is up; the composer steers or stops. */
export const SheetRunning = { render: () => <Authoring sheet running scheme="dark" /> };
/** A text document: the reading page fills the screen and the same footer field opens the conversation. */
export const TextDocument = { render: () => <Authoring kind="text" scheme="dark" /> };
export const TextDocumentLight = { render: () => <Authoring kind="text" scheme="light" /> };
/** The text document with the conversation sheet up. */
export const TextDocumentSheet = { render: () => <Authoring kind="text" sheet scheme="dark" /> };

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'xs' | 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    flex: { flex: 1 },
    reading: { gap: theme.spacing(3), paddingHorizontal: theme.spacing(5), paddingVertical: theme.spacing(4) },
    docTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    docHeading: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    docBody: text('base', theme.colors.text),
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      paddingTop: theme.spacing(3),
      paddingBottom: theme.spacing(2),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    back: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    flip: { transform: [{ rotate: '180deg' }] },
    headerText: { flex: 1, gap: 2 },
    title: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    subtitle: text('sm', theme.colors.dim),
    canvas: {
      flex: 1,
      margin: theme.spacing(2),
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors.deep,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    surface: { alignSelf: 'stretch' },
    page: {
      gap: theme.spacing(3),
      padding: theme.spacing(5),
      backgroundColor: theme.colors.panel,
    },
    pageTop: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: theme.spacing(4) },
    logo: { width: 72, height: 12, borderRadius: 3, backgroundColor: theme.colors.green },
    nav: { width: 88, height: 8, borderRadius: 3, backgroundColor: theme.colors.border },
    headline: { width: '92%', height: 24, borderRadius: 3, backgroundColor: theme.colors.hi },
    headlineShort: { width: '64%' },
    copy: { width: '96%', height: 8, borderRadius: 3, backgroundColor: theme.colors.dim },
    copyShort: { width: '78%' },
    cta: { width: 112, height: 32, borderRadius: 16, marginTop: theme.spacing(2), backgroundColor: theme.colors.green },
    hero: {
      height: 150,
      marginTop: theme.spacing(4),
      borderRadius: theme.borderRadius.lg,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors['tint-green'],
    },
    heroMark: { width: 72, height: 72, borderRadius: 36, backgroundColor: theme.colors['edge-green'] },
    tools: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(2), paddingBottom: theme.spacing(6) },
    bar: {
      flexDirection: 'row',
      alignItems: 'center',
      padding: theme.spacing(1),
      borderWidth: 1,
      borderColor: theme.colors.border,
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors.panel,
    },
    tool: {
      flex: 1,
      minWidth: 44,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 0,
      paddingVertical: theme.spacing(1.5),
    },
    selected: { backgroundColor: theme.colors['tint-green'] },
    toolLabel: text('xs', theme.colors.dim),
    toolLabelSelected: { color: theme.colors.green, fontWeight: theme.fontWeight.semibold },
    divider: { width: 1, alignSelf: 'stretch', marginVertical: theme.spacing(2), backgroundColor: theme.colors.border },
    footer: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    // Outlined like the composer it opens, so it reads as a place to type rather than a button.
    field: {
      flex: 1,
      height: 44,
      justifyContent: 'center',
      paddingHorizontal: theme.spacing(4),
      borderRadius: 22,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    placeholder: text('base', theme.colors.dim),
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      height: '58%',
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      borderTopWidth: 1,
      borderLeftWidth: 1,
      borderRightWidth: 1,
      borderColor: theme.colors['border-soft'],
      // The page surface, not the rail: this is the conversation itself, and its bubbles are drawn on rail.
      backgroundColor: theme.colors.bg,
      overflow: 'hidden',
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
      paddingLeft: theme.spacing(5),
      paddingRight: theme.spacing(2),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    sheetTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flex: 1 },
    transcript: { gap: theme.spacing(3), padding: theme.spacing(4) },
    dock: { gap: theme.spacing(1.5), paddingHorizontal: theme.spacing(3), paddingBottom: theme.spacing(8) },
    about: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5), paddingHorizontal: theme.spacing(2) },
    aboutText: { ...text('sm', theme.colors.dim), flex: 1 },
  };
});
