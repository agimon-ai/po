/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed. Target stories for the pinned evidence preview (Step 6).
 */
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';

import { buildPinnedHtmlReportDocument } from '../_lib/approvalActivityModel';
import { EvidencePreviewView } from './EvidencePreviewView';

const SHA = '4b7e19d2c0a35f6812e9d4c7b0a3f5e6d1c2b9a8f7e6d5c4b3a2f1e0d9c8b7a6';
/** A 1 by 1 pixel PNG, small enough to keep fixtures readable. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const html = buildPinnedHtmlReportDocument(
  '<html><body style="font-family:system-ui,sans-serif;margin:16px"><h1>Release notes</h1><p>Three fixes and one new setting. Nothing ships until you approve.</p></body></html>',
  'notes/release.html',
  [],
).html;
const noop = () => undefined;

function Frame({ children, scheme }: { children: ReactNode; scheme?: 'light' | 'dark' }) {
  /** An explicit scheme wins; otherwise follow the renderer's dark mode. */
  const dark =
    scheme === undefined
      ? typeof window !== 'undefined' &&
        (window.matchMedia('(prefers-color-scheme: dark)').matches ||
          document.documentElement.classList.contains('dark'))
      : scheme === 'dark';
  return (
    <div
      ref={(node) => {
        if (node) applyTheme(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!, node);
      }}
      className="min-h-screen w-screen bg-po-bg p-6 font-sans text-po-text"
    >
      <div className="max-w-2xl rounded-lg border border-po-border bg-po-panel">{children}</div>
    </div>
  );
}

const meta = { title: 'Approval/EvidencePreviewView', tags: ['style-system', 'mockup', 'web'] };
export default meta;

export const Html = {
  render: () => (
    <Frame>
      <EvidencePreviewView
        body={{
          kind: 'ready',
          label: 'release.html',
          mimeType: 'text/html',
          encoding: 'utf8',
          content: html,
          sizeBytes: 18_204,
          sha256: SHA,
        }}
        onOpenInTab={noop}
      />
    </Frame>
  ),
};
export const Image = {
  render: () => (
    <Frame>
      <EvidencePreviewView
        body={{
          kind: 'ready',
          label: 'Signups chart',
          mimeType: 'image/png',
          encoding: 'base64',
          content: PIXEL,
          sizeBytes: 68,
          sha256: SHA,
        }}
      />
    </Frame>
  ),
};
export const Text = {
  render: () => (
    <Frame>
      <EvidencePreviewView
        body={{
          kind: 'ready',
          label: 'migration.sql',
          mimeType: 'text/plain',
          encoding: 'utf8',
          content:
            'ALTER TABLE invoices ADD COLUMN settled_at timestamptz;\nUPDATE invoices SET settled_at = paid_at WHERE paid_at IS NOT NULL;',
          sizeBytes: 1_480,
          sha256: SHA,
        }}
      />
    </Frame>
  ),
};
export const Loading = {
  render: () => (
    <Frame>
      <EvidencePreviewView body={{ kind: 'loading' }} />
    </Frame>
  ),
};
export const Failed = {
  render: () => (
    <Frame>
      <EvidencePreviewView
        body={{ kind: 'failed', message: 'This snapshot is no longer on this computer.' }}
        onRetry={noop}
      />
    </Frame>
  ),
};
