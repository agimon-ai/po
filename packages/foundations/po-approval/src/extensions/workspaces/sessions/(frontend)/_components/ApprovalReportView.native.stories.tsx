/* Target stories for the pinned report view on phones (Step 6). */
import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, useWindowDimensions, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { buildPinnedHtmlReportDocument, type PinnedReportAsset } from '../_lib/approvalActivityModel';
import { ApprovalReportView } from './ApprovalReportView.native';

const REPORT_PATH = 'approvals/2026-05-14-weekly-report-3f9a1c2e/report.html';
const SHA = '9f2c4e81a7b03d5566e1f0c2b8a94d17e3c6b2a05f18d9e7c4b3a2f1e0d9c8b7';
/** A 1 by 1 pixel PNG, small enough to keep fixtures readable. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const REPORT_HTML = `<html><body><link rel="stylesheet" href="report.css"><main><h1>Weekly report</h1><p>Signups rose 12% week over week. Two churn risks need a decision before Friday.</p><h2>What changes if you approve</h2><ul><li>Send the summary to the finance channel</li><li>Archive last week's draft</li></ul><img src="chart.png" alt="Signups chart" width="320" height="120"></main></body></html>`;
const ASSETS: PinnedReportAsset[] = [
  {
    path: 'approvals/2026-05-14-weekly-report-3f9a1c2e/report.css',
    mimeType: 'text/css',
    encoding: 'utf8',
    content:
      'body{font-family:system-ui,sans-serif;margin:24px;line-height:1.5}h1{font-size:22px}img{border-radius:6px}',
  },
  {
    path: 'approvals/2026-05-14-weekly-report-3f9a1c2e/chart.png',
    mimeType: 'image/png',
    encoding: 'base64',
    content: PIXEL,
  },
];
const ready = buildPinnedHtmlReportDocument(REPORT_HTML, REPORT_PATH, ASSETS);
/** The same report with a budget too tight for the chart, so the chart is left out. */
const lean = buildPinnedHtmlReportDocument(REPORT_HTML, REPORT_PATH, ASSETS, { maxChars: ready.html.length - 1 });
const base = { title: 'Weekly report for finance', path: REPORT_PATH, sizeBytes: 42_310, sha256: SHA };
const noop = () => undefined;

function Frame({ children, scheme = 'light' }: { children: ReactNode; scheme?: 'light' | 'dark' }) {
  const { height } = useWindowDimensions();
  // Set every time: the renderer reuses one runtime across stories, so a theme left by another story would leak.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={[styles.screen, { minHeight: height }]}>{children}</View>
    </PoNativeProvider>
  );
}

/** Stands in for the host's isolated HTML renderer: shows the report's readable text. */
function renderFilePreview({ html }: { html: string }) {
  const text = html
    .replace(/<(head|style)[^>]*>[\s\S]*?<\/\1>/gu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return <Text style={styles.body}>{text}</Text>;
}

const meta = { title: 'Approval/ApprovalReportView (native)', tags: ['style-system', 'mockup', 'native'] };
export default meta;

export const Rendered = {
  render: () => (
    <Frame>
      <ApprovalReportView
        {...base}
        renderFilePreview={renderFilePreview}
        body={{ kind: 'ready', ...ready }}
        onOpenInAuthor={noop}
        onOpenFolder={noop}
      />
    </Frame>
  ),
};
export const RenderedDark = {
  render: () => (
    <Frame scheme="dark">
      <ApprovalReportView
        {...base}
        renderFilePreview={renderFilePreview}
        body={{ kind: 'ready', ...ready }}
        onOpenInAuthor={noop}
        onOpenFolder={noop}
      />
    </Frame>
  ),
};
export const Loading = {
  render: () => (
    <Frame>
      <ApprovalReportView {...base} renderFilePreview={renderFilePreview} body={{ kind: 'loading' }} />
    </Frame>
  ),
};
export const StaleRevision = {
  render: () => (
    <Frame>
      <ApprovalReportView
        {...base}
        renderFilePreview={renderFilePreview}
        body={{ kind: 'ready', ...ready }}
        status={{ kind: 'stale' }}
        onShowLatest={noop}
        onOpenInAuthor={noop}
      />
    </Frame>
  ),
};
export const DecidedWithFolder = {
  render: () => (
    <Frame>
      <ApprovalReportView
        {...base}
        renderFilePreview={renderFilePreview}
        body={{ kind: 'ready', ...ready }}
        status={{ kind: 'decided', label: 'Approved' }}
        onOpenFolder={noop}
      />
    </Frame>
  ),
};
export const OmittedImagesNotice = {
  render: () => (
    <Frame>
      <ApprovalReportView
        {...base}
        renderFilePreview={renderFilePreview}
        body={{ kind: 'ready', ...lean }}
        onOpenFolder={noop}
      />
    </Frame>
  ),
};
export const TooLarge = {
  render: () => (
    <Frame>
      <ApprovalReportView
        {...base}
        renderFilePreview={renderFilePreview}
        sizeBytes={3_400_000}
        body={{ kind: 'too_large' }}
        onOpenInAuthor={noop}
      />
    </Frame>
  ),
};
export const Failed = {
  render: () => (
    <Frame>
      <ApprovalReportView
        {...base}
        renderFilePreview={renderFilePreview}
        body={{ kind: 'failed', message: 'The computer that holds this report is offline.' }}
        onRetry={noop}
        onOpenFolder={noop}
      />
    </Frame>
  ),
};

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  body: {
    padding: theme.spacing(4),
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    color: theme.colors.text,
    backgroundColor: theme.colors.panel,
  },
}));
