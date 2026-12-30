import { t, useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  ChevronRightIcon,
  CloseIcon,
  fontOf,
  Input,
  Sheet,
  SheetContent,
  SparklesIcon,
  Spinner,
} from '@agimon-ai/po-native-components';
import { useSurfaceActivity } from '@agimon-ai/po-native-components/surfaceActivity';
import {
  type CommandInfo,
  type CompletionItem,
  type CompletionKind,
  commandCompletions,
  fileCompletions,
  HOST_SLOTS,
  type MentionableSession,
  sessionCompletions,
  slotFills,
  TRIGGER_CHARS,
} from '@agimon-ai/po-web-dashboard/core';
import { Effect } from 'effect';
import { type ComponentType, useEffect, useEffectEvent, useState } from 'react';
import { AccessibilityInfo, Animated, Easing, Image, Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

type Translate = (key: string, fallback: string) => string;

/** The phone's way into `@`, `$` and `/`: what each kind is called and what it is for. */
function completionKinds(
  t: Translate,
): readonly { kind: CompletionKind; title: string; hint: string; search: string; none: string }[] {
  return [
    {
      kind: 'file',
      title: t('nativeDashboard.completion.filesTitle', 'Mention'),
      hint: t('nativeDashboard.completion.filesHint', 'Mention people, profiles, sessions or files'),
      search: t('nativeDashboard.completion.filesSearch', 'Search mentions'),
      none: t('nativeDashboard.completion.filesNone', 'No mentions match'),
    },
    {
      kind: 'skill',
      title: t('nativeDashboard.completion.skillsTitle', 'Skills'),
      hint: t('nativeDashboard.completion.skillsHint', 'Use one of your skills'),
      search: t('nativeDashboard.completion.skillsSearch', 'Search skills'),
      none: t('nativeDashboard.completion.skillsNone', 'No skills match'),
    },
    {
      kind: 'command',
      title: t('nativeDashboard.completion.commandsTitle', 'Slash commands'),
      hint: t('nativeDashboard.completion.commandsHint', 'Run a session command'),
      search: t('nativeDashboard.completion.commandsSearch', 'Search commands'),
      none: t('nativeDashboard.completion.commandsNone', 'No commands match'),
    },
  ];
}
/** The hub is a tunnel away, so wait for a pause in typing before asking it. */
const FILE_SEARCH_DEBOUNCE_MS = 150;

interface Suggestion extends CompletionItem {
  group?: string;
  disabled?: boolean;
  askOnce?: () => void;
  select?: () => void;
}
export interface CompletionSource {
  directory?: {
    members?: readonly string[];
    pick?: (label: string, token: string, privateNote: boolean) => void;
    audience?: string;
    active?: number;
    present?: readonly string[];
    outside?: readonly string[];
    profiles?: readonly { name: string; askOnce?: () => void }[];
  };
  peopleOnly?: boolean;
  commands: readonly CommandInfo[];
  searchFiles: (query: string) => Promise<string[]>;
  /** References plugins offer before workspace files. */
  references?: (query: string) => readonly { path: string; detail?: string }[];
  /** Sessions `@` may name, offered before files. */
  sessions?: () => readonly MentionableSession[];
}

/** A row a plugin adds after the three kinds, and the page it opens in this sheet. */
interface InsertPage {
  key: string;
  title: string;
  hint: string;
  glyph: string;
  component: ComponentType<WebPluginSlotProps>;
}

function textField(data: unknown, key: string): string | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const value: unknown = Reflect.get(data, key);
  return typeof value === 'string' ? value : undefined;
}

/**
 * The phone's `composer-menu` fills. The cockpit draws a fill's component as the
 * menu row itself; a sheet has room for a page, so here `data.title` (with
 * optional `hint` and `glyph`) is the row and the component is the page.
 */
function insertPages(sessionId: string | null, t: ReturnType<typeof useT>): InsertPage[] {
  return slotFills(HOST_SLOTS.composerMenu, sessionId).flatMap(({ pluginId, id, data, component }) => {
    const translateCopy: unknown =
      typeof data === 'object' && data !== null ? Reflect.get(data, 'translateCopy') : undefined;
    const copy: unknown = typeof translateCopy === 'function' ? translateCopy(t) : data;
    const title = textField(copy, 'title');
    if (!component || title === undefined) return [];
    const hint = textField(copy, 'hint') ?? '';
    const glyph = textField(data, 'glyph') ?? title.charAt(0);
    return [{ key: `${pluginId}:${id}`, title, hint, glyph, component }];
  });
}
/** The items one kind offers for a query; files come from the hub, the rest from the session's commands. */
export function useCompletionItems(
  source: CompletionSource | undefined,
  kind: CompletionKind | null,
  query: string,
): Suggestion[] | undefined {
  const [files, setFiles] = useState<{ query: string; items: string[] }>();
  const searchable = useSurfaceActivity() && source?.searchFiles !== undefined;
  // Hosts rebuild searchFiles every render; an effect event keeps a streaming session from restarting the debounce forever.
  const searchFiles = useEffectEvent(
    (text: string) => source?.searchFiles(text) ?? Effect.runPromise(Effect.succeed([] as string[])),
  );
  useEffect(() => {
    if (kind !== 'file' || !searchable) return;
    let current = true;
    const timer = setTimeout(() => {
      void searchFiles(query).then((found) => {
        if (current) setFiles({ query, items: found });
      });
    }, FILE_SEARCH_DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [kind, query, searchable]);
  if (source === undefined || kind === null) return [];
  if (kind !== 'file') return commandCompletions(source.commands, kind, query);
  // Sessions come from memory, so they show at once; files join them when the hub answers.
  const sessions = sessionCompletions(source.sessions?.() ?? [], query);
  const references = source.references?.(query) ?? [];
  const matches = (name: string) => name.toLowerCase().includes(query.toLowerCase());
  const directory = source.directory;
  const privateNote = source.peopleOnly;
  const neutral = (name: string) => name.replaceAll(/@session:/gi, '@session :');
  const items: Suggestion[] = [
    ...(directory?.members ?? []).filter(matches).map((label) => ({
      group: t('nativeDashboard.mentions.room', 'In this session'),
      label,
      insert: neutral('@' + label) + ' ',
      select: () => directory?.pick?.(label, neutral('@' + label), Boolean(privateNote)),
      detail: directory?.present?.includes(label) ? t('nativeDashboard.room.here', 'Here now') : undefined,
    })),
    ...(directory?.outside ?? []).filter(matches).map((label) => ({
      group: t('nativeDashboard.mentions.outside', 'Teammates (not in room)'),
      label,
      insert: '',
      disabled: true,
      detail: t(
        'nativeDashboard.mentions.guard',
        "Can't see this session · Mentioning never grants access · No notification sent",
      ),
    })),
    ...(directory?.profiles ?? [])
      .filter((profile) => matches(profile.name))
      .map(({ name, askOnce }) => ({
        group: t('nativeDashboard.mentions.profiles', 'Profiles'),
        label: name,
        insert: '',
        disabled: privateNote || !askOnce,
        askOnce: privateNote ? undefined : askOnce,
        detail:
          privateNote || !askOnce
            ? t('nativeDashboard.mentions.unavailable', 'Ask once unavailable')
            : t('nativeDashboard.mentions.ask', 'Ask once'),
      })),
    ...sessions.map((item) => ({
      ...item,
      group: t('nativeDashboard.mentions.sessions', 'Sessions'),
      insert: privateNote ? neutral(item.label) + ' ' : item.insert,
      detail: privateNote
        ? t('nativeDashboard.mentions.plain', 'Text only · No access granted')
        : t('nativeDashboard.mentions.grant', 'Shares read access with the assistant') + ' · ' + item.detail,
    })),
    ...fileCompletions(files?.query === query ? files.items : [], references).map((item) => ({
      ...item,
      group: t('nativeDashboard.mentions.files', 'Files'),
      insert: neutral(item.insert),
    })),
  ];
  return files?.query === query || items.length > 0 ? items : undefined;
}

/** Completion items as tappable rows: the name in mono, what it does beneath. */
export function CompletionRows({
  items,
  onPick,
}: {
  items: readonly Suggestion[];
  onPick: (item: CompletionItem) => void;
}) {
  return (
    <View style={styles.list}>
      {items.map((item, index) => (
        <View key={index + item.insert}>
          {item.group && item.group !== items[index - 1]?.group ? (
            <Text accessibilityRole="header" style={styles.group}>
              {item.group}
            </Text>
          ) : null}
          <Pressable
            disabled={item.disabled}
            accessibilityState={{ disabled: Boolean(item.disabled) }}
            accessibilityRole="button"
            accessibilityLabel={item.detail ? `${item.label}, ${item.detail}` : item.label}
            onPress={() => {
              if (!item.disabled) {
                if (item.askOnce) item.askOnce();
                else {
                  item.select?.();
                  onPick(item);
                }
              }
            }}
            style={({ pressed }) => [styles.item, index > 0 && styles.divider, pressed && styles.pressed]}
          >
            <View style={styles.flex}>
              <Text style={styles.itemLabel} numberOfLines={1} ellipsizeMode="middle">
                {item.label}
              </Text>
              {item.detail ? <Text style={styles.meta}>{item.detail}</Text> : null}
            </View>
          </Pressable>
        </View>
      ))}
    </View>
  );
}

export interface CompletionSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  source: CompletionSource;
  onPick: (kind: CompletionKind, item: CompletionItem) => void;
  /** Opens on one kind's search rather than the choice of kinds. */
  defaultKind?: CompletionKind;
  defaultQuery?: string;
  /** Opens on a plugin page, keyed `<pluginId>:<fillId>`. */
  defaultPage?: string;
  /** The session's plugin props; with them, its `composer-menu` fills join the list. */
  slotProps?: WebPluginSlotProps;
  /** Rows after the pages that close the sheet and run, such as attaching a photo or file. */
  actions?: readonly InsertAction[];
}

export interface InsertAction {
  key: string;
  glyph: string;
  title: string;
  hint: string;
  onPress: () => void;
}

/** The magic button's sheet: choose Files, Skills, Slash commands, a plugin page or an attachment, then pick one. */
export function CompletionSheet({
  open,
  onOpenChange,
  source,
  onPick,
  defaultKind,
  defaultQuery = '',
  defaultPage,
  slotProps,
  actions = [],
}: CompletionSheetProps) {
  const t = useT();
  const kinds = completionKinds(t);
  const [kind, setKind] = useState<CompletionKind | null>(defaultKind ?? null);
  const [pageKey, setPageKey] = useState<string | null>(defaultPage ?? null);
  const [query, setQuery] = useState(defaultQuery);
  const items = useCompletionItems(source, kind, query);
  const page = kinds.find((entry) => entry.kind === kind);
  const pages = slotProps ? insertPages(slotProps.sessionId, t) : [];
  const plugin = pages.find((entry) => entry.key === pageKey);

  const choose = (next: CompletionKind | null) => {
    setKind(next);
    setPageKey(null);
    setQuery('');
  };
  const close = (next: boolean) => {
    if (!next) choose(null);
    onOpenChange(next);
  };
  const rows = [
    ...kinds.map((entry) => ({
      key: entry.kind,
      glyph: TRIGGER_CHARS[entry.kind],
      title: entry.title,
      hint: entry.hint,
      onPress: () => choose(entry.kind),
    })),
    ...pages.map((entry) => ({ ...entry, onPress: () => setPageKey(entry.key) })),
    ...actions.map((entry) => ({
      ...entry,
      onPress: () => {
        close(false);
        entry.onPress();
      },
    })),
  ];

  return (
    <Sheet open={open} onOpenChange={close}>
      <SheetContent>
        <View style={styles.head}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('nativeDashboard.completion.back', 'Back to insert')}
            onPress={() => (source.peopleOnly ? close(false) : choose(null))}
            disabled={page === undefined && plugin === undefined}
            style={[styles.back, page === undefined && plugin === undefined && styles.hidden]}
          >
            <View style={styles.flip}>
              <ChevronRightIcon size={18} color="hi" />
            </View>
          </Pressable>
          <Text style={styles.title} accessibilityRole="header">
            {page?.title ?? plugin?.title ?? t('nativeDashboard.completion.title', 'Insert')}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('nativeDashboard.completion.close', 'Close')}
            onPress={() => close(false)}
            style={styles.back}
          >
            <CloseIcon size={16} color="hi" />
          </Pressable>
        </View>
        {plugin && slotProps ? (
          <plugin.component
            {...slotProps}
            appendComposerDraft={(text) => {
              slotProps.appendComposerDraft(text);
              close(false);
            }}
          />
        ) : (
          <View style={styles.body}>
            {page === undefined ? (
              <View style={styles.list}>
                {rows.map((entry, index) => (
                  <Pressable
                    key={entry.key}
                    accessibilityRole="button"
                    accessibilityLabel={entry.hint ? `${entry.title}, ${entry.hint}` : entry.title}
                    onPress={entry.onPress}
                    style={({ pressed }) => [styles.item, index > 0 && styles.divider, pressed && styles.pressed]}
                  >
                    <View style={styles.glyph}>
                      <Text style={styles.glyphText}>{entry.glyph}</Text>
                    </View>
                    <View style={styles.flex}>
                      <Text style={styles.kindLabel}>{entry.title}</Text>
                      {entry.hint ? <Text style={styles.meta}>{entry.hint}</Text> : null}
                    </View>
                    <ChevronRightIcon size={16} color="faint" />
                  </Pressable>
                ))}
              </View>
            ) : (
              <>
                <Input
                  value={query}
                  onChangeText={setQuery}
                  placeholder={page.search}
                  accessibilityLabel={page.search}
                  autoFocus
                  autoCapitalize="none"
                  autoCorrect={false}
                />
                {items === undefined ? (
                  <View style={styles.waiting}>
                    <Spinner size="small" color="dim" label={t('nativeDashboard.completion.searching', 'Searching')} />
                  </View>
                ) : items.length === 0 ? (
                  <Text style={styles.none}>{page.none}</Text>
                ) : (
                  <CompletionRows
                    items={items}
                    onPick={(item) => {
                      onPick(page.kind, item);
                      close(false);
                    }}
                  />
                )}
              </>
            )}
          </View>
        )}
      </SheetContent>
    </Sheet>
  );
}

function WorkingRing() {
  const surfaceActive = useSurfaceActivity();
  const [progress] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!surfaceActive) return;
    const loop = Animated.loop(
      Animated.timing(progress, {
        toValue: 1,
        duration: 1200,
        easing: (value: number) => Easing.linear(value),
        isInteraction: false,
        useNativeDriver: true,
      }),
    );
    let initial = true;
    const update = (reduce: boolean) => {
      initial = false;
      loop.reset();
      if (!reduce) loop.start();
    };
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', update);
    void AccessibilityInfo.isReduceMotionEnabled().then(
      (reduce) => {
        if (initial) update(reduce);
      },
      () => {
        // Keep the ring still if the motion preference is unavailable.
        if (initial) update(true);
      },
    );
    return () => {
      initial = false;
      subscription.remove();
      loop.stop();
    };
  }, [progress, surfaceActive]);
  const rotate = progress.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  return <Animated.View pointerEvents="none" style={[styles.ring, { transform: [{ rotate }] }]} />;
}

/** The composer's round button that opens the sheet. */
export function CompletionButton({
  onPress,
  portrait,
  working,
}: {
  onPress: () => void;
  portrait?: string;
  working?: boolean;
}) {
  const t = useT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ busy: Boolean(portrait && working) }}
      accessibilityLabel={t('nativeDashboard.completion.open', 'Insert or attach')}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => [styles.magic, pressed && styles.magicPressed]}
    >
      {portrait ? (
        <Image accessible={false} source={{ uri: portrait }} resizeMode="contain" style={styles.face} />
      ) : (
        <SparklesIcon size={16} color="green" />
      )}
      {portrait && working ? <WorkingRing /> : null}
    </Pressable>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const mono = fontOf(theme.fontFamily.mono);
  const text = (size: 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    flex: { flex: 1, minWidth: 0 },
    hidden: { opacity: 0 },
    flip: { transform: [{ rotate: '180deg' }] },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: theme.spacing(3),
      paddingBottom: theme.spacing(2),
    },
    group: {
      ...text('sm', theme.colors.hi),
      fontWeight: theme.fontWeight.semibold,
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2),
    },
    back: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    title: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flex: 1, textAlign: 'center' },
    body: { gap: theme.spacing(3), paddingHorizontal: theme.spacing(4), paddingBottom: theme.spacing(4) },
    list: {
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.bg,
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
    pressed: { backgroundColor: theme.colors['tint-green'] },
    glyph: {
      width: 32,
      height: 32,
      borderRadius: 16,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors['tint-green'],
    },
    glyphText: { ...text('lg', theme.colors.green), fontFamily: mono, fontWeight: theme.fontWeight.semibold },
    kindLabel: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    itemLabel: { ...text('base', theme.colors.hi), fontFamily: mono },
    meta: text('sm', theme.colors.dim),
    none: { ...text('base', theme.colors.dim), textAlign: 'center', paddingVertical: theme.spacing(4) },
    waiting: { alignItems: 'center', paddingVertical: theme.spacing(6) },
    face: { width: 24, height: 24 },
    ring: {
      position: 'absolute',
      width: 32,
      height: 32,
      borderRadius: 16,
      borderWidth: 2,
      borderColor: 'transparent',
      borderTopColor: theme.colors.green,
    },
    magic: {
      width: 32,
      height: 32,
      borderRadius: 16,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors['tint-green'],
    },
    magicPressed: { opacity: 0.7 },
  };
});
