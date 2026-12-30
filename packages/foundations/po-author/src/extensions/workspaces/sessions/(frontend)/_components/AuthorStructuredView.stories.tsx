/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`. The view groups fragments differently for
 * cell documents (csv/xlsx) than for slide documents, so both appear here.
 */
import type { AuthorDisplayedRegion } from '../_lib/authorViewportTypes';
import type { AuthorWorkspaceDocument } from '../_lib/authorWorkspaceStore';
import { AuthorStructuredView } from './AuthorStructuredView';

const base = { annotations: [], revisions: [], saveRequest: 0, version: 1, savedVersion: 1 } as const;

const sheet: AuthorWorkspaceDocument = {
  ...base,
  path: 'data/budget.csv',
  kind: 'csv',
  structuredFormat: 'csv',
  fragments: [
    { id: 'f1', kind: 'cell', text: 'quarter', location: 'row 1, column 1', readOnly: true },
    { id: 'f2', kind: 'cell', text: 'spend', location: 'row 1, column 2', readOnly: true },
    { id: 'f3', kind: 'cell', text: 'Q1', location: 'row 2, column 1' },
    { id: 'f4', kind: 'cell', text: '12400', location: 'row 2, column 2' },
    { id: 'f5', kind: 'cell', text: 'Q2', location: 'row 3, column 1' },
    { id: 'f6', kind: 'cell', text: '15900', location: 'row 3, column 2' },
  ],
};

// A formula cell and a protected sheet are read-only, as the XLSX parser marks them.
const workbook: AuthorWorkspaceDocument = {
  ...base,
  path: 'artifact:gridcraft-demo-edited.xlsx',
  kind: 'xlsx',
  structuredFormat: 'xlsx',
  fragments: [
    { id: 'x1', kind: 'cell', text: '7', location: 'xl/worksheets/sheet1.xml!A1' },
    { id: 'x2', kind: 'cell', text: '14', location: 'xl/worksheets/sheet1.xml!B1', readOnly: true },
    { id: 'x3', kind: 'cell', text: '2', location: 'xl/worksheets/sheet2.xml!A1', readOnly: true },
    { id: 'x4', kind: 'cell', text: '4', location: 'xl/worksheets/sheet2.xml!B1', readOnly: true },
  ],
};
const slides: AuthorWorkspaceDocument = {
  ...base,
  path: 'deck/launch.pptx',
  kind: 'pptx',
  structuredFormat: 'pptx',
  fragments: [
    { id: 's1', kind: 'slide', text: 'Launch plan', location: 'ppt/slides/slide1.xml' },
    { id: 's2', kind: 'text-run', text: 'Ship the beta in week three.', location: 'ppt/slides/slide2.xml' },
  ],
};

const marked: readonly AuthorDisplayedRegion[] = [
  {
    ordinal: 1,
    region: {
      id: 'r1',
      documentPath: sheet.path,
      revision: 1,
      comment: 'Check this against the ledger.',
      anchor: { kind: 'cell', fragmentId: 'f4', location: 'row 2, column 2' },
      viewport: { width: 720, height: 480 },
      createdAt: 1_717_000_000_000,
    },
  },
];

const meta = {
  title: 'Author/AuthorStructuredView',
  component: AuthorStructuredView,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">csv · one region marked</span>
        <AuthorStructuredView sessionId="s1" document={sheet} displayedRegions={marked} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          xlsx · formula and protected sheet read-only
        </span>
        <AuthorStructuredView sessionId="s1" document={workbook} displayedRegions={[]} />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">pptx · slide text view</span>
        <AuthorStructuredView sessionId="s1" document={slides} displayedRegions={[]} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">no fragments</span>
        <AuthorStructuredView
          sessionId="s1"
          document={{ ...base, path: 'data/empty.csv', kind: 'csv', fragments: [] }}
          displayedRegions={[]}
        />
      </div>
    </div>
  ),
};
