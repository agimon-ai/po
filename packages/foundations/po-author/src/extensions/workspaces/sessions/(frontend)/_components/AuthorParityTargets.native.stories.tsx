import { Badge, Button, fontOf, Textarea } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { AuthorStoryFrame } from '../_lib/authorStoryFrame.native';
import type { AuthorRequestRecord } from '../_lib/authorViewportTypes';
import { AuthorDocumentView, type AuthorDocumentViewProps } from './AuthorDocumentView.native';
import { AuthorFormattingSheet } from './AuthorFormattingSheet.native';
import { AuthorRequestLog } from './AuthorRequestLog.native';
import { AuthorVoiceGrid } from './AuthorVoiceGrid.native';

const meta = {
  title: 'Native/Author/AuthorParityTargets',
  component: AuthorDocumentView,
  tags: ['style-system', 'native', 'mockup'],
};
export default meta;

const SHEET = {
  kind: 'structured',
  format: 'csv',
  fragments: [
    { id: 'quarter', kind: 'cell', location: '0,0', text: 'Quarter', readOnly: true },
    { id: 'spend', kind: 'cell', location: '0,1', text: 'Spend', readOnly: true },
    { id: 'q1', kind: 'cell', location: '1,0', text: 'Q1' },
    { id: 'amount', kind: 'cell', location: '1,1', text: '12400' },
  ],
} satisfies AuthorDocumentViewProps['body'];
const SLIDES = {
  kind: 'structured',
  format: 'pptx',
  fragments: [
    { id: 'title', kind: 'slide', location: 'ppt/slides/slide1.xml', text: 'Launch plan' },
    { id: 'body', kind: 'text-run', location: 'ppt/slides/slide2.xml', text: 'Ship the beta in week three.' },
  ],
} satisfies AuthorDocumentViewProps['body'];
const MARKDOWN =
  '# Gateway retries\n\nThe gateway retries three times before giving up.\n\nEach retry waits two seconds.';

function StructuredStory({
  scheme = 'dark',
  slides = false,
  edit = false,
  xlsx = false,
}: {
  scheme?: 'light' | 'dark';
  slides?: boolean;
  edit?: boolean;
  xlsx?: boolean;
}) {
  const initial: Extract<AuthorDocumentViewProps['body'], { kind: 'structured' }> = slides ? SLIDES : SHEET;
  const [fragments, setFragments] = useState(initial.fragments);
  return (
    <AuthorStoryFrame scheme={scheme}>
      <AuthorDocumentView
        name={slides ? 'launch.pptx' : xlsx ? 'budget.xlsx' : 'budget.csv'}
        body={xlsx ? { ...SHEET, format: 'xlsx' } : initial}
        notes={[]}
        status={{ state: 'idle' }}
        edit={edit ? { fragments, saving: false } : undefined}
        onEditFragmentChange={(id, text) =>
          setFragments((current) => current.map((fragment) => (fragment.id === id ? { ...fragment, text } : fragment)))
        }
      />
    </AuthorStoryFrame>
  );
}
export const Playground = { render: () => <StructuredStory /> };
export const SpreadsheetLight = { render: () => <StructuredStory scheme="light" /> };
export const Workbook = { render: () => <StructuredStory xlsx /> };
export const Slides = { render: () => <StructuredStory slides /> };
export const SlidesLight = { render: () => <StructuredStory slides scheme="light" /> };
export const EditingSpreadsheet = { render: () => <StructuredStory edit /> };
export const EditingSpreadsheetLight = { render: () => <StructuredStory edit scheme="light" /> };

// Approved native request presentation. No invented per-annotation progress or unavailable change previews.
const REQUEST: AuthorRequestRecord = {
  id: 'request-latest',
  documentPath: 'docs/spec.md',
  revision: 3,
  requestText: 'Tighten the retry wording and name the backoff.',
  status: 'CHANGING',
  currentOperation: 'Agent is working on this request',
  createdAt: 3,
  updatedAt: 4,
  regions: [
    {
      id: 'retry-note',
      documentPath: 'docs/spec.md',
      revision: 3,
      anchor: { kind: 'text-range', startOffset: 0, endOffset: 48, startLine: 3, endLine: 3 },
      quote: 'The gateway retries three times before giving up.',
      comment: 'Say how long the backoff waits.',
      viewport: { width: 402, height: 852 },
      createdAt: 3,
    },
  ],
};
const EARLIER_REQUEST: AuthorRequestRecord = {
  ...REQUEST,
  id: 'request-earlier',
  requestText: 'Shorten the introduction.',
  status: 'COMPLETE',
  currentOperation: undefined,
  createdAt: 1,
  updatedAt: 2,
};
function RequestDetails({ scheme = 'dark', failed = false }: { scheme?: 'light' | 'dark'; failed?: boolean }) {
  const latest: AuthorRequestRecord = failed
    ? { ...REQUEST, status: 'FAILED', currentOperation: undefined, error: 'The document changed under this request.' }
    : REQUEST;
  return (
    <AuthorStoryFrame scheme={scheme}>
      <ScrollView contentContainerStyle={s.content}>
        <AuthorRequestLog requests={[EARLIER_REQUEST, latest]} />
        <Text style={s.secondary}>Design target. Request lifecycle integration is not connected in this story.</Text>
      </ScrollView>
    </AuthorStoryFrame>
  );
}
export const RequestDetailsTarget = { render: () => <RequestDetails /> };
export const RequestDetailsLight = { render: () => <RequestDetails scheme="light" /> };
export const RequestFailureTarget = { render: () => <RequestDetails failed /> };
export const RequestFailureLight = { render: () => <RequestDetails failed scheme="light" /> };

// Fixed layout targets only. No agent calls, source mutation or live voice session.
const GRID_IMAGE = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="480"><rect width="360" height="480" fill="#f4f1ea"/><rect x="20" y="24" width="92" height="16" rx="4" fill="#1f6f5c"/><rect x="20" y="90" width="280" height="26" rx="4" fill="#2b2a28"/><rect x="20" y="130" width="210" height="26" rx="4" fill="#2b2a28"/><rect x="20" y="190" width="270" height="10" rx="3" fill="#8d877b"/><rect x="20" y="214" width="230" height="10" rx="3" fill="#8d877b"/><rect x="20" y="260" width="120" height="36" rx="18" fill="#1f6f5c"/><rect x="20" y="332" width="320" height="128" rx="12" fill="#d9e6df"/><circle cx="180" cy="396" r="44" fill="#1f6f5c" opacity=".35"/></svg>',
)}`;
function VoiceGrid({
  scheme = 'dark',
  kind = 'text',
}: {
  scheme?: 'light' | 'dark';
  kind?: 'text' | 'image' | 'structured';
}) {
  const path = kind === 'image' ? 'landing.png' : kind === 'structured' ? 'budget.csv' : 'spec.md';
  return (
    <AuthorStoryFrame scheme={scheme}>
      <View style={s.content}>
        <Text style={s.title}>{path}</Text>
        <Badge tone="magenta">Voice feedback</Badge>
        <Text style={s.secondary}>Say a cell, like C3, and your feedback. Po adds a note, not an edit.</Text>
        <AuthorVoiceGrid
          body={
            kind === 'image'
              ? { kind: 'image', uri: GRID_IMAGE, aspectRatio: 0.75 }
              : kind === 'text'
                ? { kind: 'text', text: MARKDOWN }
                : SHEET
          }
        />
        <Text style={s.secondary}>
          {kind === 'text'
            ? 'Text feedback attaches to whole source lines.'
            : kind === 'structured'
              ? 'Grid labels name the view, not spreadsheet cells. Only visible cells can receive notes.'
              : 'Notes follow the visible image at its current zoom. The original stays unchanged.'}
        </Text>
      </View>
    </AuthorStoryFrame>
  );
}
export const VoiceGridTarget = { render: () => <VoiceGrid /> };
export const VoiceGridLight = { render: () => <VoiceGrid scheme="light" /> };
export const VoiceGridImage = { render: () => <VoiceGrid kind="image" /> };
export const VoiceGridImageLight = { render: () => <VoiceGrid kind="image" scheme="light" /> };
export const VoiceGridSpreadsheet = { render: () => <VoiceGrid kind="structured" /> };
export const VoiceGridSpreadsheetLight = { render: () => <VoiceGrid kind="structured" scheme="light" /> };

function FormattingSheetTarget({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  const [open, setOpen] = useState(true);
  return (
    <AuthorStoryFrame scheme={scheme}>
      <View style={s.content}>
        <Text style={s.title}>docs/spec.md</Text>
        <Button variant="outline" onPress={() => setOpen(true)}>
          Formatting
        </Button>
        <Textarea accessibilityLabel="Edit docs/spec.md" rows={16} value={MARKDOWN} readOnly />
        <Text style={s.secondary}>Layout preview. Try formatting in the live editor.</Text>
      </View>
      <AuthorFormattingSheet open={open} onOpenChange={setOpen} onFormat={() => setOpen(false)} />
    </AuthorStoryFrame>
  );
}
export const FormattingSheet = { render: () => <FormattingSheetTarget /> };
export const FormattingSheetLight = { render: () => <FormattingSheetTarget scheme="light" /> };

const s = StyleSheet.create((theme: PoNativeTheme) => ({
  content: { gap: theme.spacing(3), padding: theme.spacing(4) },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  secondary: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
}));
