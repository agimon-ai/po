import { useT } from '@agimon-ai/po-core/web';
import { Effect } from 'effect';
import {
  createContext,
  type ComponentProps,
  isValidElement,
  type KeyboardEvent,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';

import { FileIcon, FolderIcon, GlobeIcon, GridIcon } from '../icons/icons';
import {
  type MarkdownMedia,
  MarkdownMediaContext,
  type MarkdownMediaContextValue,
  type MarkdownMediaReview,
} from '../lib/markdownMedia';
import { exactReference, REFERENCE_URL_PREFIX, referenceFromUrl, remarkReferences } from '../lib/markdownReferences';
import { CodeBlock } from './CodeBlock';
import { MediaViewerDialog } from './MediaViewerDialog';

const REMARK_PLUGINS = [remarkGfm];
const ARTIFACT_REFERENCE = /^@?artifact:/u;
// Only a caller that draws references gets them split out of the prose.
const REMARK_PLUGINS_WITH_REFERENCES = [remarkGfm, remarkReferences];

/**
 * Draws a reference as a chip. Explicit Markdown artifact links also supply their text label.
 * Undefined leaves the reference as plain text.
 */
export type ReferenceRenderer = (reference: string, label?: string) => ReactNode | undefined;
const ReferenceContext = createContext<ReferenceRenderer | undefined>(undefined);

// No size: inline code follows the prose it sits in, 15px in the conversation
// and 13px in a compact transcript, so a path never reads smaller than its sentence.
const CODE_CLASS = 'rounded bg-po-deep px-1 py-px font-mono text-po-green';

/** The 12px kind icon a resolved inline path shows: a Space file, an artifact, a folder or a file. */
function FileLinkKindIcon({ label }: { label: string }) {
  const Icon = /^@?space:/u.test(label)
    ? GlobeIcon
    : ARTIFACT_REFERENCE.test(label)
      ? GridIcon
      : label.endsWith('/')
        ? FolderIcon
        : FileIcon;
  return <Icon aria-hidden data-slot="file-link-kind" className="mr-1 inline size-3 align-[-1px]" />;
}

/**
 * Button behaviour on an inline element. A real <button> lays out as inline-block, so a long
 * path becomes a full-width box with centred text instead of wrapping with its sentence.
 */
function inlineButton(onActivate: () => void) {
  return {
    role: 'button',
    tabIndex: 0,
    onClick: onActivate,
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      onActivate();
    },
  } as const;
}

/**
 * What a piece of inline code opens, when the host knows.
 *
 * Returning undefined leaves the span as plain code, which is the answer for
 * everything a message quotes that is not a file: a class name, a flag, a
 * command. The caller decides what counts, because only it knows which files
 * the session has.
 */
export type FileLinkHandler = (text: string, explicit?: boolean) => (() => void) | undefined;

/**
 * Passed by context rather than as a component prop so the component map stays
 * a module constant. Rebuilding that map per render gives react-markdown new
 * component identities, which remounts the whole rendered tree on every frame
 * of a streaming reply.
 */
const FileLinkContext = createContext<FileLinkHandler | undefined>(undefined);

/** `path` is the file the host resolved the image to, kept as review provenance. */
type ImageLoader = (path: string) => Promise<{ url: string; dispose(): void; path?: string }>;
const ImageContext = createContext<ImageLoader | undefined>(undefined);

function Image({ src, alt, width }: ComponentProps<'img'>) {
  const loader = useContext(ImageContext);
  const media = useContext(MarkdownMediaContext);
  const t = useT();
  const artifact = typeof src === 'string' && ARTIFACT_REFERENCE.test(src);
  let path: string | undefined;
  if (typeof src === 'string' && src !== '' && (artifact || !/^(?:[a-z][a-z\d+.-]*:|\/\/|#|\?)/i.test(src))) {
    try {
      path = decodeURIComponent((artifact && src.startsWith('@') ? src.slice(1) : src).split(/[?#]/, 1)[0]!);
    } catch {
      // An invalid encoded filename is shown as unavailable, never fetched.
      path = '';
    }
  }
  const [loaded, setLoaded] = useState<{
    path: string;
    loader: ImageLoader;
    url?: string;
    sourcePath?: string;
    failed?: boolean;
  }>();
  useEffect(() => {
    if (loader === undefined || path === undefined) return;
    let active = true;
    let asset: Awaited<ReturnType<ImageLoader>> | undefined;
    void Effect.runPromise(
      Effect.callback<void>((resume) => {
        queueMicrotask(() => resume(Effect.void));
      }).pipe(
        Effect.flatMap(() =>
          Effect.sync(() => {
            if (active) setLoaded(undefined);
          }),
        ),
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
            setLoaded({ path, loader, url: result.url, sourcePath: result.path ?? path });
          }),
        ),
        Effect.catch(() =>
          Effect.sync(() => {
            if (active) setLoaded({ path, loader, failed: true });
          }),
        ),
      ),
    );
    return () => {
      active = false;
      asset?.dispose();
    };
  }, [path, loader]);
  const current = loaded?.path === path && loaded?.loader === loader ? loaded : undefined;
  const unavailable = current?.failed === true || (artifact && loader === undefined);
  if (unavailable || (loader !== undefined && path !== undefined && current?.url === undefined))
    return (
      <span role={unavailable ? 'alert' : 'status'} title={path}>
        {unavailable
          ? t('webComponents.markdown.imageUnavailable', '{name} (unavailable)', {
              name: alt || path || t('webComponents.media.image', 'Image'),
            })
          : t('webComponents.markdown.imageLoading', '{name} (loading...)', {
              name: alt || path || t('webComponents.media.image', 'Image'),
            })}
      </span>
    );
  const url = loader !== undefined && path !== undefined ? current?.url : src;
  const image = (
    <img
      src={url}
      width={width}
      alt={alt ?? ''}
      onError={loader !== undefined && path !== undefined ? () => setLoaded({ path, loader, failed: true }) : undefined}
      className="max-h-[480px] max-w-full rounded border border-po-border"
    />
  );
  if (media === undefined || typeof url !== 'string' || url === '') return image;
  const title = alt || path || t('webComponents.media.image', 'Image');
  return (
    <button
      type="button"
      data-testid="markdown-media-open"
      aria-label={t('webComponents.media.openFullScreen', 'Open {name} full screen', { name: title })}
      onClick={() => media.open({ kind: 'image', title, url, sourcePath: current?.sourcePath ?? path })}
      className="max-w-full cursor-zoom-in rounded focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:outline-none"
    >
      {image}
    </button>
  );
}

function Code({ className, children, ...rest }: ComponentProps<'code'>) {
  const onFileLink = useContext(FileLinkContext);
  const renderReference = useContext(ReferenceContext);
  const t = useT();
  // Only a single-line span with no language class is a candidate: a fenced
  // block is content, not a reference, and its own renderer owns it.
  const label = typeof children === 'string' && !children.includes('\n') ? children : undefined;
  const candidate = label !== undefined && className === undefined;
  // A span that is exactly one `@scheme:value` draws as prose does; one the renderer declines stays code.
  const reference = candidate && renderReference !== undefined ? exactReference(label) : undefined;
  const drawn = reference === undefined ? undefined : renderReference?.(reference);
  if (drawn !== undefined) return drawn;
  const open = !candidate || reference !== undefined ? undefined : onFileLink?.(label);
  if (open !== undefined && label !== undefined) {
    return (
      <code
        {...inlineButton(open)}
        data-testid="markdown-file-link"
        title={t('webComponents.fileLink.open', 'open {path}', { path: label })}
        className={`${CODE_CLASS} cursor-pointer border border-transparent decoration-po-green/40 underline-offset-2 hover:border-po-border-soft hover:text-po-hi hover:underline focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:outline-none`}
      >
        <FileLinkKindIcon label={label} />
        {label}
      </code>
    );
  }
  return (
    <code
      {...rest}
      className={`${className ?? ''} ${CODE_CLASS} [pre_&]:bg-transparent [pre_&]:p-0 [pre_&]:text-po-hi`}
    >
      {children}
    </code>
  );
}

function Link({ href, children }: ComponentProps<'a'>) {
  const onFileLink = useContext(FileLinkContext);
  const renderReference = useContext(ReferenceContext);
  const t = useT();
  const reference = referenceFromUrl(href);
  if (reference !== undefined) return renderReference?.(reference) ?? children;
  let path = href;
  try {
    path = href === undefined ? undefined : decodeURIComponent(href);
  } catch {
    path = undefined;
  }
  if (href !== undefined && ARTIFACT_REFERENCE.test(href)) {
    if (path === undefined) return children;
    const artifact = path.startsWith('@') ? path.slice(1) : path;
    return renderReference?.(artifact, textOf(children).trim() || undefined) ?? children;
  }
  const isFile = path !== undefined && path !== '' && !/^(?:[a-z][a-z\d+.-]*:|\/\/|#|\?)/i.test(path);
  const open = isFile ? onFileLink?.(path!, true) : undefined;
  if (open !== undefined)
    return (
      <span
        {...inlineButton(open)}
        data-testid="markdown-file-link"
        title={t('webComponents.fileLink.open', 'open {path}', { path: path ?? '' })}
        className="cursor-pointer text-po-blue underline decoration-po-blue/50 focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:outline-none"
      >
        {children}
      </span>
    );
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="rounded text-po-blue underline decoration-po-blue/50 focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:outline-none"
    >
      {children}
    </a>
  );
}

/** Flatten Markdown children for code and plain-text chip labels, never nesting controls. */
function textOf(children: ReactNode): string {
  if (typeof children === 'string') return children;
  if (Array.isArray(children)) return children.map((child) => textOf(child as ReactNode)).join('');
  if (isValidElement<{ children?: ReactNode; alt?: string }>(children)) {
    return children.props.alt ?? textOf(children.props.children);
  }
  return '';
}

/**
 * A fenced block, read off the <code> child that carries its language.
 *
 * The block is handed to `CodeBlock` whole rather than rendered as a styled
 * <pre> around inline code, because a fence is content with its own
 * presentation: it is coloured, it can be copied, and a mermaid fence is a
 * picture. A <pre> that came from raw HTML has no such child and keeps the
 * plain box.
 */
function Pre({ children }: ComponentProps<'pre'>) {
  const code = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children : undefined;
  if (code === undefined)
    return (
      <pre className="overflow-x-auto rounded border border-po-border bg-po-deep p-2.5 text-sm leading-relaxed">
        {children}
      </pre>
    );
  // Markdown ends every fence with a newline the author did not type.
  return <CodeBlock text={textOf(code.props.children).replace(/\n$/, '')} className={code.props.className} />;
}
// Use the fallback img so local pictures go through the document loader, not browser srcset requests.
const DOCUMENT_PLUGINS: NonNullable<ComponentProps<typeof ReactMarkdown>['rehypePlugins']> = [
  rehypeRaw,
  [
    rehypeSanitize,
    { ...defaultSchema, tagNames: defaultSchema.tagNames?.filter((tag) => tag !== 'source' && tag !== 'picture') },
  ],
];

const COMPONENTS: Components = {
  p: ({ node, children }) => (
    <p
      className={
        node?.properties.align === 'center' ? 'text-center [&_img]:inline-block' : 'whitespace-pre-wrap break-words'
      }
    >
      {children}
    </p>
  ),
  strong: ({ children }) => <strong className="font-semibold text-po-hi">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  del: ({ children }) => <del className="text-po-dim line-through">{children}</del>,
  a: ({ href, children }) => (
    <Link href={href}>
      <MarkdownMediaContext.Provider value={undefined}>{children}</MarkdownMediaContext.Provider>
    </Link>
  ),
  code: Code,
  pre: Pre,
  ul: ({ children }) => <ul className="list-disc pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="list-decimal pl-5">{children}</ol>,
  li: ({ children }) => <li className="whitespace-pre-wrap break-words">{children}</li>,
  // Headings step up from the prose they sit in and never shrink below it, so a
  // reply's `##` reads as a heading in both the 15px conversation and a 13px
  // compact transcript. h4 to h6 keep the prose size and lean on weight alone.
  h1: ({ children }) => <h1 className="mt-2 text-2xl font-semibold text-po-hi first:mt-0">{children}</h1>,
  h2: ({ children }) => <h2 className="mt-2 text-xl font-semibold text-po-hi first:mt-0">{children}</h2>,
  h3: ({ children }) => <h3 className="mt-1 text-lg font-semibold text-po-hi first:mt-0">{children}</h3>,
  h4: ({ children }) => <h4 className="font-semibold text-po-hi">{children}</h4>,
  h5: ({ children }) => <h5 className="font-semibold text-po-text">{children}</h5>,
  h6: ({ children }) => <h6 className="font-semibold text-po-dim">{children}</h6>,
  blockquote: ({ children }) => (
    <blockquote className="border-l-2 border-po-border pl-3 text-po-dim">{children}</blockquote>
  ),
  hr: () => <hr className="border-po-border-soft" />,
  table: ({ children }) => (
    <div className="overflow-x-auto">
      <table className="border-collapse">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border border-po-border bg-po-deep px-2 py-1 text-left font-semibold text-po-hi">{children}</th>
  ),
  td: ({ node, width, children }) => (
    <td
      width={width}
      align={node?.properties.align === 'center' ? 'center' : undefined}
      className="border border-po-border px-2 py-1 align-top"
    >
      {children}
    </td>
  ),
  img: Image,
};

/** GitHub-flavored Markdown using the cockpit's safe, shared presentation. */
export function Markdown({
  text,
  onFileLink,
  renderReference,
  loadImage,
  documentPath,
  renderMediaReview,
}: {
  text: string;
  onFileLink?: FileLinkHandler;
  /** Draws `@scheme:value` references in prose; without it they stay plain text. */
  renderReference?: ReferenceRenderer;
  loadImage?: ImageLoader;
  /** The file this Markdown came from, passed to a reviewer of its pictures. */
  documentPath?: string;
  /** Annotate and review surface for an opened picture; without it the viewer only pans and zooms. */
  renderMediaReview?: MarkdownMediaReview;
}) {
  const [opened, setOpened] = useState<MarkdownMedia>();
  const media = useMemo<MarkdownMediaContextValue>(
    () => ({ open: (next) => setOpened({ ...next, ...(documentPath === undefined ? {} : { documentPath }) }) }),
    [documentPath],
  );
  const close = () => setOpened(undefined);
  return (
    <FileLinkContext.Provider value={onFileLink}>
      <ReferenceContext.Provider value={renderReference}>
        <ImageContext.Provider value={loadImage}>
          <MarkdownMediaContext.Provider value={media}>
            <div className="flex min-w-0 flex-col gap-2">
              <ReactMarkdown
                remarkPlugins={renderReference === undefined ? REMARK_PLUGINS : REMARK_PLUGINS_WITH_REFERENCES}
                rehypePlugins={documentPath === undefined ? undefined : DOCUMENT_PLUGINS}
                components={COMPONENTS}
                urlTransform={(url, key, node) =>
                  (key === 'src' && node.tagName === 'img' && ARTIFACT_REFERENCE.test(url)) ||
                  (key === 'href' && (url.startsWith(REFERENCE_URL_PREFIX) || ARTIFACT_REFERENCE.test(url)))
                    ? url
                    : defaultUrlTransform(url)
                }
              >
                {text}
              </ReactMarkdown>
            </div>
            <MediaViewerDialog
              media={opened}
              onClose={close}
              review={opened === undefined ? undefined : renderMediaReview?.(opened, close)}
            />
          </MarkdownMediaContext.Provider>
        </ImageContext.Provider>
      </ReferenceContext.Provider>
    </FileLinkContext.Provider>
  );
}
