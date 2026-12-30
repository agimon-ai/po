import { useT } from '@agimon-ai/po-core/native';
import { Effect } from 'effect';
import { createContext, memo, type ReactNode, useContext, useEffect, useMemo, useState } from 'react';
import { Image, Linking, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import {
  exactReference,
  type MarkdownBlock,
  type MarkdownHeadingLevel,
  type MarkdownInline,
  parseMarkdown,
  REFERENCE_HREF_PREFIX,
} from '../lib/markdown';
import { READING, inlineLength, inlinePrefix } from '../lib/reading';
import { useReadingPage } from '../lib/useReadingPage';
import { CodeBlock } from './CodeBlock';
import { ShowMore } from './ShowMore';

/*
 * Markdown in the web component's element styles, from the package's own
 * parser: headings, paragraphs, lists, code spans and fences, bold, italic,
 * links, images, blockquotes and tables. Web links open with Linking; a file
 * path goes to the host. Raw HTML blocks are left out, as on the web.
 */

/**
 * What a piece of inline code, a relative link or an `@scheme:value` reference
 * (handed over as `scheme:value`) opens, when the host knows.
 * Returning undefined leaves it as plain code or an ordinary link. The same
 * contract as the web Markdown's handler.
 */
export type FileLinkHandler = (text: string, explicit?: boolean) => (() => void) | undefined;

/** Passed by context so the inline renderers stay module functions. */
const InitialPageContext = createContext(1);

const FileLinkContext = createContext<FileLinkHandler | undefined>(undefined);

/**
 * How an `@scheme:value` reference (handed over as `scheme:value`) is drawn, such as a chip that
 * opens it. Undefined leaves it to `onFileLink`: a plain link when claimed, else text. The same
 * contract as the web Markdown's renderer. What it returns sits inside Text, so it must be Text.
 * `onLongPress` is the surrounding text's, such as a message's actions, for the chip to pass on.
 */
export type ReferenceRenderer = (reference: string, options?: { onLongPress?: () => void }) => ReactNode | undefined;
const ReferenceContext = createContext<ReferenceRenderer | undefined>(undefined);

/** Loads a relative image path from the host; the same contract as the web Markdown's `loadImage`. */
export type MarkdownImageLoader = (path: string) => Promise<{ url: string; dispose(): void }>;

const ImageContext = createContext<MarkdownImageLoader | undefined>(undefined);

/** What a tapped image hands the host: its source as written, the address it drew from and its alt text. */
export interface MarkdownImagePress {
  src: string;
  uri: string;
  alt: string;
}

export type MarkdownImagePressHandler = (image: MarkdownImagePress) => void;

const ImagePressContext = createContext<MarkdownImagePressHandler | undefined>(undefined);

/** The surrounding long press (such as a message's actions), so nested text and chips pass it on. */
const LongPressContext = createContext<(() => void) | undefined>(undefined);

const URL_OR_ANCHOR = /^(?:[a-z][a-z\d+.-]*:|\/\/|#|\?)/i;
/** Sources an Image may load as written; any other scheme stays its alt text. */
const DIRECT_IMAGE = /^(?:https?:|data:image\/)/i;
/** Until the image reports its size, it holds a landscape box rather than collapsing. */
const PLACEHOLDER_RATIO = 16 / 9;

function decoded(href: string): string | undefined {
  try {
    return decodeURIComponent(href);
  } catch {
    return undefined;
  }
}

function InlineCode({ text, originalText = text }: { text: string; originalText?: string }) {
  const onFileLink = useContext(FileLinkContext);
  const renderReference = useContext(ReferenceContext);
  // A span that is exactly one reference draws as prose does; one the renderer declines stays code.
  const reference = renderReference === undefined ? undefined : exactReference(originalText);
  const onLongPress = useContext(LongPressContext);
  const drawn = reference === undefined ? undefined : renderReference?.(reference, { onLongPress });
  const open = reference !== undefined || originalText.includes('\n') ? undefined : onFileLink?.(originalText);
  const t = useT();
  if (drawn !== undefined) return drawn;
  if (open !== undefined) {
    return (
      <Text
        accessibilityRole="link"
        accessibilityHint={t('nativeComponents.markdown.openHint', 'open {target}', { target: originalText })}
        onPress={open}
        onLongPress={onLongPress}
        style={[styles.code, styles.fileLink]}
      >
        {text}
      </Text>
    );
  }
  return <Text style={styles.code}>{text}</Text>;
}

function InlineLink({ href, children }: { href: string; children: ReactNode }) {
  const onFileLink = useContext(FileLinkContext);
  const renderReference = useContext(ReferenceContext);
  const onLongPress = useContext(LongPressContext);
  const t = useT();
  // A reference the host does not open stays text; it is never handed to the system as a URL.
  if (href.startsWith(REFERENCE_HREF_PREFIX)) {
    const reference = decoded(href.slice(REFERENCE_HREF_PREFIX.length));
    const drawn = reference === undefined ? undefined : renderReference?.(reference, { onLongPress });
    if (drawn !== undefined) return drawn;
    const open = reference === undefined ? undefined : onFileLink?.(reference);
    if (open === undefined) return <Text>{children}</Text>;
    return (
      <Text
        accessibilityRole="link"
        accessibilityHint={t('nativeComponents.markdown.openHint', 'open {target}', { target: reference ?? '' })}
        onPress={open}
        onLongPress={onLongPress}
        style={styles.link}
      >
        {children}
      </Text>
    );
  }
  const path = decoded(href);
  const isFile = path !== undefined && path !== '' && !URL_OR_ANCHOR.test(path);
  const open = isFile ? onFileLink?.(path, true) : undefined;
  return (
    <Text
      accessibilityRole="link"
      onPress={() => {
        if (open !== undefined) open();
        else if (!isFile) void Linking.openURL(href).catch(() => false); // Unsupported URL schemes stay a no-op.
      }}
      onLongPress={onLongPress}
      style={styles.link}
    >
      {children}
    </Text>
  );
}

/** One image: a file path through the host's loader, or a web or data address as written. */
function MarkdownImage({ src, alt }: { src: string; alt: string }) {
  const loader = useContext(ImageContext);
  const onImagePress = useContext(ImagePressContext);
  const onLongPress = useContext(LongPressContext);
  const t = useT();
  const imageName = alt || t('nativeComponents.markdown.image', 'Image');
  // An invalid encoded filename is shown as unavailable, never fetched.
  const source = src.startsWith('@artifact:') || src.startsWith('@temporary:') ? src.slice(1) : src;
  const path =
    URL_OR_ANCHOR.test(source) && !source.startsWith('artifact:') && !source.startsWith('temporary:')
      ? undefined
      : (decoded(source.split(/[?#]/u, 1)[0]!) ?? '');
  const [loaded, setLoaded] = useState<{ path: string; url?: string; failed?: boolean }>();
  const [ratio, setRatio] = useState(PLACEHOLDER_RATIO);
  useEffect(() => {
    if (loader === undefined || path === undefined) return;
    let active = true;
    let asset: Awaited<ReturnType<MarkdownImageLoader>> | undefined;
    void Effect.runPromise(
      Effect.callback<void>((resume) => {
        queueMicrotask(() => resume(Effect.void));
      }).pipe(
        Effect.flatMap(() =>
          path === '' ? Effect.fail(undefined) : Effect.tryPromise({ try: () => loader(path), catch: () => undefined }),
        ),
        Effect.tap((result) =>
          Effect.sync(() => {
            if (!active) {
              result.dispose();
              return;
            }
            asset = result;
            setLoaded({ path, url: result.url });
          }),
        ),
        Effect.catch(() =>
          Effect.sync(() => {
            // The failure is shown in place, as the web image does.
            if (active) setLoaded({ path, failed: true });
          }),
        ),
      ),
    );
    return () => {
      active = false;
      asset?.dispose();
    };
  }, [path, loader]);
  const current = loaded?.path === path ? loaded : undefined;
  const uri = path === undefined ? (DIRECT_IMAGE.test(src) ? src : undefined) : current?.url;
  if (uri === undefined || current?.failed) {
    const waiting = path !== undefined && loader !== undefined && current === undefined;
    return (
      <Text
        style={[styles.prose, styles.imageState]}
        accessibilityRole={waiting ? 'text' : 'alert'}
        onLongPress={onLongPress}
      >
        {waiting
          ? t('nativeComponents.markdown.imageLoading', '{name} (loading\u2026)', { name: alt || path || imageName })
          : t('nativeComponents.markdown.imageUnavailable', '{name} (unavailable)', { name: alt || path || imageName })}
      </Text>
    );
  }
  const image = (
    <Image
      source={{ uri }}
      accessibilityLabel={imageName}
      accessibilityIgnoresInvertColors
      resizeMode="contain"
      onLoad={({ nativeEvent }) => {
        const fit = (width: number, height: number) => {
          if (width > 0 && height > 0) setRatio(width / height);
        };
        // iOS and Android report the size with the event; react-native-web does not, so it asks.
        const size = (nativeEvent as { source?: { width: number; height: number } } | undefined)?.source;
        if (size !== undefined) fit(size.width, size.height);
        else Image.getSize(uri, fit, () => undefined);
      }}
      onError={() => setLoaded({ path: path ?? src, failed: true })}
      style={[styles.image, { aspectRatio: ratio }]}
    />
  );
  if (onImagePress === undefined && onLongPress === undefined) return image;
  // A tappable image opens in the host's viewer; a long press still reaches the message's actions.
  return (
    <Pressable
      accessibilityRole={onImagePress === undefined ? undefined : 'imagebutton'}
      accessibilityLabel={imageName}
      accessibilityHint={
        onImagePress === undefined
          ? undefined
          : t('nativeComponents.markdown.openHint', 'open {target}', { target: imageName })
      }
      onPress={onImagePress === undefined ? undefined : () => onImagePress({ src, uri, alt })}
      onLongPress={onLongPress}
      style={styles.imagePress}
    >
      {image}
    </Pressable>
  );
}
function renderInline(nodes: readonly MarkdownInline[]): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.type) {
      case 'text':
        return node.text;
      case 'code':
        return <InlineCode key={index} text={node.text} originalText={node.originalText} />;
      case 'strong':
        return (
          <Text key={index} style={styles.strong}>
            {renderInline(node.children)}
          </Text>
        );
      case 'em':
        return (
          <Text key={index} style={styles.em}>
            {renderInline(node.children)}
          </Text>
        );
      case 'link':
        return (
          <InlineLink key={index} href={node.href}>
            {renderInline(node.children)}
          </InlineLink>
        );
      case 'image':
        // Inside a heading or list item an image keeps to its alt text; paragraphs draw it.
        return node.alt;
    }
  });
}

/**
 * A table read column by column: every cell keeps to one line inside the sideways scroll, so each
 * column takes its widest cell and the rows line up without a table layout.
 */
function MarkdownTable({ header, rows }: { header: MarkdownInline[][]; rows: MarkdownInline[][][] }) {
  const initialPage = useContext(InitialPageContext);
  const t = useT();
  const onLongPress = useContext(LongPressContext);
  const [rowPage, setRows] = useState(initialPage);
  const [columnPage, setColumns] = useState(initialPage);
  const [cellPage, setCells] = useState(initialPage);
  const visibleRows = rows.slice(0, READING.rows * Math.max(initialPage, rowPage));
  const visibleHeader = header.slice(0, READING.columns * Math.max(initialPage, columnPage));
  const limit = READING.cell * Math.max(initialPage, cellPage);
  const clipped = [visibleHeader, ...visibleRows.map((row) => row.slice(0, visibleHeader.length))].some((row) =>
    row.some((cell) => inlineLength(cell) > limit),
  );
  return (
    <View style={styles.root}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View style={styles.table}>
          {visibleHeader.map((cell, column) => (
            <View key={column}>
              <Text style={[styles.prose, styles.cell, styles.headCell]} onLongPress={onLongPress}>
                {renderInline(inlinePrefix(cell, limit))}
                {inlineLength(cell) > limit ? '…' : ''}
              </Text>
              {visibleRows.map((row, index) => (
                <Text key={index} style={[styles.prose, styles.cell]} onLongPress={onLongPress}>
                  {renderInline(inlinePrefix(row[column] ?? [], limit))}
                  {inlineLength(row[column] ?? []) > limit ? '…' : ''}
                </Text>
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
      <Text style={styles.meta}>
        {t(
          'nativeComponents.markdown.tableSummary',
          '{shownRows} of {totalRows} rows · {shownColumns} of {totalColumns} columns',
          {
            shownRows: visibleRows.length,
            totalRows: rows.length,
            shownColumns: visibleHeader.length,
            totalColumns: header.length,
          },
        )}
        {clipped ? ` · ${t('nativeComponents.markdown.cellLimit', 'Cells: first {limit} characters', { limit })}` : ''}
      </Text>
      <View style={styles.actions}>
        {visibleRows.length < rows.length ? (
          <ShowMore
            label={t('nativeComponents.markdown.showMoreRows', 'Show more rows')}
            onPress={() => setRows((page) => page + 1)}
          />
        ) : null}
        {visibleHeader.length < header.length ? (
          <ShowMore
            label={t('nativeComponents.markdown.showMoreColumns', 'Show more columns')}
            onPress={() => setColumns((page) => page + 1)}
          />
        ) : null}
        {clipped ? (
          <ShowMore
            label={t('nativeComponents.markdown.showMoreCells', 'Show more cell text')}
            onPress={() => setCells((page) => page + 1)}
          />
        ) : null}
      </View>
    </View>
  );
}

/** One Show more for the whole document: a single tap reveals every hidden part and clipped text. */
function Blocks({ blocks, quoted = false }: { blocks: MarkdownBlock[]; quoted?: boolean }) {
  const initialPage = useContext(InitialPageContext);
  const t = useT();
  const [revealedPage, setPage] = useState(initialPage);
  const page = Math.max(initialPage, revealedPage);
  const visible = blocks.slice(0, READING.parts * page).map((block) => boundBlock(block, page));
  const hiddenParts = visible.length < blocks.length;
  return (
    <InitialPageContext.Provider value={page}>
      {visible.map(({ block }, index) => (
        <View key={index} style={styles.root}>
          <Block block={block} first={index === 0} quoted={quoted} />
        </View>
      ))}
      {hiddenParts || visible.some(({ clipped }) => clipped) ? (
        <ShowMore
          label={t('nativeComponents.markdown.showMore', 'Show more')}
          summary={
            hiddenParts
              ? t('nativeComponents.markdown.partsSummary', '{shown} of {total} parts', {
                  shown: visible.length,
                  total: blocks.length,
                })
              : undefined
          }
          onPress={() => setPage(Infinity)}
        />
      ) : null}
    </InitialPageContext.Provider>
  );
}

/** A heading, paragraph or list cut to the page's character budget, and whether anything was cut. */
function boundBlock(block: MarkdownBlock, page: number): { block: MarkdownBlock; clipped: boolean } {
  const limit = READING.characters * page;
  if (block.type === 'heading' || block.type === 'paragraph') {
    const children = inlinePrefix(block.children, limit);
    return { block: { ...block, children }, clipped: inlineLength(children) < inlineLength(block.children) };
  }
  if (block.type !== 'list') return { block, clipped: false };
  let remaining = limit;
  let shown = 0;
  const items = [];
  for (const item of block.items.slice(0, READING.parts * page)) {
    if (remaining <= 0) break;
    const next = inlinePrefix(item, remaining);
    items.push(next);
    const length = inlineLength(next);
    shown += length;
    remaining -= length;
  }
  const total = block.items.reduce((sum, item) => sum + inlineLength(item), 0);
  return { block: { ...block, items }, clipped: shown < total || items.length < block.items.length };
}

function Block({ block, first, quoted = false }: { block: MarkdownBlock; first: boolean; quoted?: boolean }) {
  const initialPage = useContext(InitialPageContext);
  const onLongPress = useContext(LongPressContext);
  const prose = [styles.prose, quoted && styles.quoted];
  switch (block.type) {
    case 'heading':
      return (
        <Text
          accessibilityRole="header"
          onLongPress={onLongPress}
          style={[...prose, styles.heading(block.level), first && styles.firstHeading, quoted && styles.quoted]}
        >
          {renderInline(block.children)}
        </Text>
      );
    case 'paragraph': {
      // An image breaks the paragraph's text into runs, since an Image cannot sit inside Text.
      const parts: ReactNode[] = [];
      let run: MarkdownInline[] = [];
      const flush = () => {
        if (run.length > 0)
          parts.push(
            <Text key={parts.length} style={prose} onLongPress={onLongPress}>
              {renderInline(run)}
            </Text>,
          );
        run = [];
      };
      for (const node of block.children) {
        if (node.type !== 'image') {
          run.push(node);
          continue;
        }
        flush();
        parts.push(<MarkdownImage key={parts.length} src={node.src} alt={node.alt} />);
      }
      flush();
      return parts.length === 1 ? parts[0] : <View style={styles.root}>{parts}</View>;
    }
    case 'list':
      return (
        <View accessibilityRole="list" style={styles.list}>
          {block.items.map((item, index) => (
            <View key={index} style={styles.item}>
              <Text style={[...prose, styles.marker]} onLongPress={onLongPress}>
                {block.ordered ? `${block.start + index}.` : '\u2022'}
              </Text>
              <Text style={[...prose, styles.itemText]} onLongPress={onLongPress}>
                {renderInline(item)}
              </Text>
            </View>
          ))}
        </View>
      );
    case 'code':
      return <CodeBlock text={block.text} language={block.language} initialPage={initialPage} />;
    case 'rule':
      return <View accessible={false} style={styles.rule} />;
    case 'quote':
      return (
        <View style={[styles.root, styles.quote]}>
          <Blocks blocks={block.children} quoted />
        </View>
      );
    case 'table':
      return <MarkdownTable header={block.header} rows={block.rows} />;
  }
}

export interface MarkdownProps {
  text: string;
  onFileLink?: FileLinkHandler;
  /** Draws `@scheme:value` references and code spans that are exactly one; without it they link plainly. */
  renderReference?: ReferenceRenderer;
  /** Loads relative image paths; without it they show as unavailable. */
  loadImage?: MarkdownImageLoader;
  /** Initial reveal pages for a restored reading position. Defaults to one. */
  initialPage?: number;
  /** Makes drawn images tappable, such as to open them full screen. */
  onImagePress?: MarkdownImagePressHandler;
  /** The surrounding long press (such as a message's actions), forwarded to prose, links, images and references. */
  onLongPress?: () => void;
}

/** Markdown in Po's shared presentation, parsed by the package's own small parser. */
export const Markdown = memo(function Markdown({
  text,
  onFileLink,
  renderReference,
  loadImage,
  initialPage = 1,
  onImagePress,
  onLongPress,
}: MarkdownProps) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  const { generation } = useReadingPage(text);
  return (
    <InitialPageContext.Provider value={initialPage}>
      <FileLinkContext.Provider value={onFileLink}>
        <ReferenceContext.Provider value={renderReference}>
          <ImageContext.Provider value={loadImage}>
            <ImagePressContext.Provider value={onImagePress}>
              <LongPressContext.Provider value={onLongPress}>
                <View style={styles.root}>
                  <Blocks key={generation} blocks={blocks} />
                </View>
              </LongPressContext.Provider>
            </ImagePressContext.Provider>
          </ImageContext.Provider>
        </ReferenceContext.Provider>
      </FileLinkContext.Provider>
    </InitialPageContext.Provider>
  );
});

/**
 * Headings step up from the prose and never shrink below it; h4 to h6 keep
 * the prose size and lean on weight, fading from `hi` to `dim`.
 */
const HEADING_STEP = { 1: '2xl', 2: 'xl', 3: 'lg', 4: 'base', 5: 'base', 6: 'base' } as const;
const HEADING_SPACE = { 1: 2, 2: 2, 3: 1, 4: 0, 5: 0, 6: 0 } as const;
const HEADING_INK = { 1: 'hi', 2: 'hi', 3: 'hi', 4: 'hi', 5: 'text', 6: 'dim' } as const;

const styles = StyleSheet.create((theme) => ({
  meta: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  actions: { flexDirection: 'row', flexWrap: 'wrap' },
  root: { minWidth: 0, gap: theme.spacing(2) },
  prose: {
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  heading: (level: MarkdownHeadingLevel) => ({
    marginTop: theme.spacing(HEADING_SPACE[level]),
    fontSize: theme.fontSize[HEADING_STEP[level]],
    lineHeight: theme.lineHeight[HEADING_STEP[level]],
    letterSpacing: theme.letterSpacing[HEADING_STEP[level]],
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors[HEADING_INK[level]],
  }),
  firstHeading: { marginTop: 0 },
  strong: { fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
  em: { fontStyle: 'italic' },
  code: {
    backgroundColor: theme.colors.deep,
    color: theme.colors.green,
    fontFamily: fontOf(theme.fontFamily.mono),
  },
  fileLink: { textDecorationLine: 'underline' },
  link: { color: theme.colors.blue, textDecorationLine: 'underline' },
  list: { gap: theme.spacing(0.5) },
  item: { flexDirection: 'row', gap: theme.spacing(2), paddingLeft: theme.spacing(1) },
  marker: { minWidth: theme.spacing(3), color: theme.colors.dim },
  itemText: { flexShrink: 1 },
  rule: { height: 1, backgroundColor: theme.colors['border-soft'] },
  // The web blockquote: a rule at the left and quieter text.
  quote: { borderLeftWidth: 2, borderLeftColor: theme.colors.border, paddingLeft: theme.spacing(3) },
  quoted: { color: theme.colors.dim },
  // The web table: bordered cells, the header on the deep surface.
  table: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderLeftWidth: 1,
    borderColor: theme.colors.border,
  },
  cell: {
    paddingHorizontal: theme.spacing(2),
    paddingVertical: theme.spacing(1),
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
  },
  headCell: { backgroundColor: theme.colors.deep, fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
  // The web image's frame: at most 480 tall, a soft border and rounded corners.
  image: {
    width: '100%',
    maxHeight: 480,
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  imageState: { color: theme.colors.dim },
  imagePress: { borderRadius: theme.borderRadius.md },
}));
