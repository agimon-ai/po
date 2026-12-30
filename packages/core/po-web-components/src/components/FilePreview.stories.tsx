import { FileIcon, FolderIcon, LockIcon, MonitorIcon } from '../icons/icons';
import { EmptyState } from './EmptyState';
import { FilePreview } from './FilePreview';

const noop = () => {};

const PREVIEW = {
  path: 'brief.md',
  content:
    '# Project brief\n\nA quiet place for the documents Po prepares for you.\n\n## Next steps\n\n- Review the proposal\n- Share the findings',
  mimeType: 'text/markdown',
};
const meta = {
  title: 'Artifacts/Preview',
  component: FilePreview,
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;
export const Playground = {
  render: () => <FilePreview source="Artifact" path="brief.md" preview={PREVIEW} />,
};
export const Loading = {
  render: () => <FilePreview source="Artifact" path="brief.md" />,
};
export const Error = {
  render: () => <FilePreview source="Artifact" path="brief.md" error="This artifact no longer exists." />,
};
export const Unavailable = {
  render: () => (
    <FilePreview
      source="Artifact"
      path="large.bin"
      preview={{
        path: 'large.bin',
        content: '',
        mimeType: 'application/octet-stream',
        unavailable: true,
        reason: 'This file is too large to preview.',
      }}
    />
  ),
};
export const Code = {
  render: () => (
    <FilePreview
      source="Artifact"
      path="example.ts"
      preview={{ path: 'example.ts', content: "const outcome = 'handled';", mimeType: 'text/plain' }}
    />
  ),
};
/** An HTML report fills the full tab height inside its sandboxed frame. */
export const HtmlFullHeight = {
  render: () => (
    <div className="flex h-[640px] w-full flex-col">
      <FilePreview
        source="Artifact"
        path="approvals/2026-05-01-release-check-1a2b3c4d/report.html"
        preview={{
          path: 'approvals/2026-05-01-release-check-1a2b3c4d/report.html',
          content:
            '<!doctype html><html><body style="font-family:system-ui;margin:24px"><h1>Release check</h1><p>All checks passed. Ready for your approval.</p></body></html>',
          mimeType: 'text/html',
        }}
      />
    </div>
  ),
};
/** A link to a folder: calm, and one step to its files. Never "no longer exists". */
export const Folder = {
  render: () => (
    <FilePreview
      source="Artifact"
      path="canvas/settings-directory-approved/"
      status={
        <EmptyState
          icon={<FolderIcon />}
          title="This is a folder"
          description="settings-directory-approved holds 10 files."
          action={{ label: 'Show files', onAction: noop }}
        />
      }
    />
  ),
};
export const Missing = {
  render: () => (
    <FilePreview
      source="Artifact"
      path="brief.md"
      status={
        <EmptyState
          icon={<FileIcon />}
          title="File not found"
          description="Po could not find brief.md. It may have been moved or renamed."
          secondaryAction={{ label: 'Show artifacts', onAction: noop }}
        />
      }
    />
  ),
};
export const Offline = {
  render: () => (
    <FilePreview
      source="Artifact"
      path="brief.md"
      status={
        <EmptyState
          icon={<MonitorIcon />}
          title="Studio Mac is offline"
          description="This file lives on Studio Mac. It opens again when the computer reconnects."
          secondaryAction={{ label: 'Reconnect', onAction: noop }}
        />
      }
    />
  ),
};
export const Denied = {
  render: () => (
    <FilePreview
      source="Linked artifact"
      path="brief.md"
      status={
        <EmptyState
          icon={<LockIcon />}
          title="This file belongs to another workspace"
          description="Open it from that workspace to see it."
        />
      }
    />
  ),
};
export const Failed = {
  render: () => (
    <FilePreview
      source="Artifact"
      path="brief.md"
      status={
        <EmptyState
          tone="error"
          title="Couldn't load this file"
          description="Studio Mac didn't answer. Your other files are fine."
          action={{ label: 'Try again', onAction: noop }}
        />
      }
    />
  ),
};
export const Retrying = {
  render: () => (
    <FilePreview
      source="Artifact"
      path="brief.md"
      status={
        <EmptyState
          tone="error"
          title="Couldn't load this file"
          description="Studio Mac didn't answer. Your other files are fine."
          action={{ label: 'Try again', onAction: noop, loading: true }}
        />
      }
    />
  ),
};
