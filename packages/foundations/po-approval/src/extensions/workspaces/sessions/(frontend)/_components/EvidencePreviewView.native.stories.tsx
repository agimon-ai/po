/* Target stories for the pinned evidence preview on phones (Step 6). */
import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text as RNText, useWindowDimensions, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { buildPinnedHtmlReportDocument } from '../_lib/approvalActivityModel';
import { EvidencePreviewView } from './EvidencePreviewView.native';

const SHA = '4b7e19d2c0a35f6812e9d4c7b0a3f5e6d1c2b9a8f7e6d5c4b3a2f1e0d9c8b7a6';
/** A 1 by 1 pixel PNG, small enough to keep fixtures readable. */
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const html = buildPinnedHtmlReportDocument(
  '<html><body style="font-family:system-ui,sans-serif;margin:16px"><h1>Release notes</h1><p>Three fixes and one new setting. Nothing ships until you approve.</p></body></html>',
  'notes/release.html',
  [],
).html;
const noop = () => undefined;

function Frame({ children, scheme = 'light' }: { children: ReactNode; scheme?: 'light' | 'dark' }) {
  const { height } = useWindowDimensions();
  // Set every time: the renderer reuses one runtime across stories, so a theme left by another story would leak.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={[styles.screen, { minHeight: height }]}>
        <View style={styles.sheet}>{children}</View>
      </View>
    </PoNativeProvider>
  );
}

/** Stands in for the host's isolated HTML renderer: shows the page's readable text. */
function renderFilePreview({ html }: { html: string }) {
  const text = html
    .replace(/<head[^>]*>[\s\S]*?<\/head>/gu, '')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return <RNText style={styles.body}>{text}</RNText>;
}

const meta = { title: 'Approval/EvidencePreviewView (native)', tags: ['style-system', 'mockup', 'native'] };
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
        renderFilePreview={renderFilePreview}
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

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  sheet: {
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  body: {
    padding: theme.spacing(3),
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    color: theme.colors.text,
  },
}));
