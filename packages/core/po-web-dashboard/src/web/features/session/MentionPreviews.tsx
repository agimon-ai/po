import { useT } from '@agimon-ai/po-core/web';
import { Badge, FileIcon } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { FileMention } from '../../lib/fileMentions';
import { loadSessionAsset, type SessionAsset } from '../../lib/sessionAsset';
import type { MessageFileLinkHandler } from './MessageMarkdown';

/** A reference a plugin owns, such as `artifact:plan.md`: the message draws it inline as a chip. */
const SCHEME_REFERENCE = /^[a-z][a-z0-9+.-]*:/iu;

function downloadName(filePath: string): string {
  return filePath.split('/').at(-1) || 'download';
}

export function MentionPreviewAsset({
  mention,
  asset,
  openFile,
}: {
  mention: FileMention;
  asset: SessionAsset;
  openFile?: () => void;
}) {
  const t = useT();
  if (mention.kind === 'image') {
    const image = (
      <img src={asset.url} alt={mention.path} className="max-h-[360px] max-w-full rounded border border-po-border" />
    );
    if (asset.contentType !== 'image/svg+xml') {
      return (
        <a href={asset.url} target="_blank" rel="noreferrer">
          {image}
        </a>
      );
    }
    return (
      <div className="flex flex-col items-start gap-1">
        {image}
        <Badge
          asChild
          size="md"
          className="max-w-full whitespace-normal break-all bg-po-panel text-po-text hover:border-po-blue/50"
        >
          <a href={asset.url} download={downloadName(mention.path)}>
            <FileIcon className="h-3 w-3 shrink-0 text-po-faint" />
            {t('webDashboard.session.downloadFile', 'Download {name}', { name: downloadName(mention.path) })}
          </a>
        </Badge>
      </div>
    );
  }
  if (mention.kind === 'video') {
    return (
      <video
        src={asset.url}
        controls
        preload="metadata"
        className="max-h-[360px] max-w-full rounded border border-po-border"
      >
        <track kind="captions" />
      </video>
    );
  }
  if (mention.kind === 'pdf') {
    return (
      <iframe
        src={asset.url}
        title={mention.path}
        sandbox=""
        className="h-[480px] w-full rounded border border-po-border bg-po-deep"
      />
    );
  }
  if (openFile) {
    return (
      <Badge
        asChild
        size="md"
        className="max-w-full self-start whitespace-normal break-all bg-po-panel text-po-text hover:border-po-blue/50"
      >
        <button type="button" onClick={openFile}>
          <FileIcon className="h-3 w-3 shrink-0 text-po-faint" />
          {mention.path}
        </button>
      </Badge>
    );
  }
  return (
    <Badge
      asChild
      size="md"
      className="max-w-full self-start whitespace-normal break-all bg-po-panel text-po-text hover:border-po-blue/50"
    >
      <a href={asset.url} download={downloadName(mention.path)}>
        <FileIcon className="h-3 w-3 shrink-0 text-po-faint" />
        {mention.path}
      </a>
    </Badge>
  );
}

function MentionPreview({
  sessionId,
  mention,
  onFileLink,
}: {
  sessionId: string;
  mention: FileMention;
  onFileLink?: MessageFileLinkHandler;
}) {
  const t = useT();
  // Mounted under a key that carries the session and the path, so a different
  // file arrives as a fresh component already in its loading state.
  const [asset, setAsset] = useState<SessionAsset | null>();
  useEffect(() => {
    let active = true;
    let held: SessionAsset | undefined;
    void loadSessionAsset(sessionId, mention.path)
      .then((loaded) => {
        if (!active) {
          loaded.dispose();
          return;
        }
        held = loaded;
        setAsset(loaded);
      })
      .catch(() => {
        if (active) setAsset(null);
      });
    return () => {
      active = false;
      held?.dispose();
    };
  }, [mention.path, sessionId]);

  if (asset) return <MentionPreviewAsset mention={mention} asset={asset} openFile={onFileLink?.(mention.path, true)} />;
  return (
    <Badge size="md" className="max-w-full self-start whitespace-normal break-all bg-po-panel text-po-dim">
      <FileIcon className="h-3 w-3 shrink-0" />
      {asset === null
        ? t('webDashboard.session.couldNotLoad', 'Could not load {path}', { path: mention.path })
        : mention.path}
    </Badge>
  );
}

/** The cwd-scoped files mentioned by a message, fetched through the sealed HTTP channel. */
export function MentionPreviews({
  sessionId,
  mentions,
  onFileLink,
}: {
  sessionId: string;
  mentions: FileMention[];
  onFileLink?: MessageFileLinkHandler;
}) {
  // A folder has no asset to fetch, so it is named in the message and left out
  // of the previews rather than fetched and reported as unloadable. A scheme
  // reference is already a chip in the message, so a badge here would repeat it.
  const previewable = mentions.filter(
    (mention) => mention.kind !== 'directory' && !SCHEME_REFERENCE.test(mention.path),
  );
  if (previewable.length === 0) return null;
  return (
    <div data-testid="mention-previews" className="flex flex-col gap-2">
      {previewable.map((mention) => (
        <div key={mention.path} data-testid="mention-preview" data-kind={mention.kind} data-path={mention.path}>
          <MentionPreview
            key={`${sessionId}\u0000${mention.path}`}
            sessionId={sessionId}
            mention={mention}
            onFileLink={onFileLink}
          />
        </div>
      ))}
    </div>
  );
}
