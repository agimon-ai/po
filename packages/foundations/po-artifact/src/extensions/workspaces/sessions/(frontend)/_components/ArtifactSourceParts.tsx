import { t, useT } from '@agimon-ai/po-core/web';
import { ageLabel, FileIcon, type FileItem } from '@agimon-ai/po-web-components';
import { createContext, type DragEvent, type ReactNode, useContext } from 'react';

import type {
  ArtifactSourceGroupProps,
  ArtifactSourceRowProps,
  ArtifactSourceTileProps,
} from '../../../../../types/artifactSource';

/** What Tile and Row need from the face; one value per render of the face. */
export interface ArtifactSourceHost {
  now: number;
  openPath?: string;
  isFresh(item: FileItem): boolean;
  open(item: FileItem): void;
  renderThumbnail(item: FileItem): ReactNode;
  renderActions(item: FileItem): ReactNode;
  /** Opens a workspace path or `artifact:<path>` in Author for plugin sections; absent without Author. */
  openInAuthor?: (path: string) => void;
  /** Drag data for an item, keyed by data type; undefined leaves it undraggable. */
  dragData?: (item: FileItem) => Record<string, string> | undefined;
}

export const ArtifactSourceHostContext = createContext<ArtifactSourceHost | null>(null);

function useHost(): ArtifactSourceHost {
  const host = useContext(ArtifactSourceHostContext);
  if (!host) throw new Error('Artifact source parts render inside the Artifacts face.');
  return host;
}

/** `draggable` and `onDragStart` for an item's button, or nothing when the host offers no drag data. */
export function dragProps(host: Pick<ArtifactSourceHost, 'dragData'>, item: FileItem) {
  const data = host.dragData?.(item);
  if (!data) return {};
  return {
    draggable: true,
    onDragStart: (event: DragEvent) => {
      for (const [type, value] of Object.entries(data)) event.dataTransfer.setData(type, value);
      event.dataTransfer.effectAllowed = 'copy';
    },
  };
}

export const FOCUS_RING =
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-po-green';

/** `4m ago`, `3h ago`, or the short date as is. */
export function agoLabel(modifiedAt: number, now: number): string {
  const age = ageLabel(modifiedAt, now);
  return /\d[mhd]$/u.test(age) ? t('artifact.ui.ago', '{age} ago', { age }) : age;
}

export function NewMark() {
  const t = useT();
  return (
    <span className="rounded-md border border-po-edge-green bg-po-tint-green px-1.5 text-sm font-semibold text-po-green">
      {t('artifact.ui.new', 'New')}
    </span>
  );
}

export function ArtifactSourceGroup({ title, meta, badge, children }: ArtifactSourceGroupProps) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="flex items-baseline gap-2 text-base font-semibold text-po-hi">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {badge ? <span className="shrink-0 self-center text-sm font-normal">{badge}</span> : null}
        {meta ? <span className="text-sm font-normal text-po-dim">{meta}</span> : null}
      </h3>
      {children}
    </section>
  );
}

export function ArtifactSourceTile({ item, label, caption }: ArtifactSourceTileProps) {
  const t = useT();
  const host = useHost();
  const fresh = host.isFresh(item);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <button
        type="button"
        aria-label={t('artifact.ui.tileLabel', '{label}, {caption}{notice}', {
          label,
          caption,
          notice: fresh ? t('artifact.ui.newNotice', ', new') : '',
        })}
        aria-current={host.openPath === item.path ? 'true' : undefined}
        onClick={() => host.open(item)}
        {...dragProps(host, item)}
        className={`relative block aspect-[4/3] w-full overflow-hidden rounded-md border border-po-border bg-po-bg aria-[current=true]:ring-2 aria-[current=true]:ring-po-green ${FOCUS_RING}`}
      >
        {host.renderThumbnail(item)}
        {fresh ? (
          <span className="absolute top-1.5 left-1.5">
            <NewMark />
          </span>
        ) : null}
      </button>
      <span className="flex items-center gap-1">
        <span className="min-w-0 flex-1 truncate text-sm text-po-dim">{caption}</span>
        {host.renderActions(item)}
      </span>
    </div>
  );
}

export function ArtifactSourceRow({
  item,
  label,
  icon: RowIcon = FileIcon,
  strong = false,
  badge,
}: ArtifactSourceRowProps) {
  const host = useHost();
  return (
    <div className="flex h-11 items-center gap-1">
      <button
        type="button"
        aria-current={host.openPath === item.path ? 'true' : undefined}
        onClick={() => host.open(item)}
        {...dragProps(host, item)}
        className={`flex h-full min-w-0 flex-1 items-center gap-3 rounded-md px-3 text-left aria-[current=true]:bg-po-tint-green ${FOCUS_RING}`}
      >
        {RowIcon ? <RowIcon aria-hidden className="size-4 shrink-0 text-po-dim" /> : null}
        <span className={`min-w-0 flex-1 truncate text-base text-po-hi ${strong ? 'font-semibold' : ''}`}>{label}</span>
        {badge ?? (host.isFresh(item) ? <NewMark /> : null)}
        <span className="text-sm text-po-dim">{agoLabel(item.modifiedAt, host.now)}</span>
      </button>
      {host.renderActions(item)}
    </div>
  );
}
