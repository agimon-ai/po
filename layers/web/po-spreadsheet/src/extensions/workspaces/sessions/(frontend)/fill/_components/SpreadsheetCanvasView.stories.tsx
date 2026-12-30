import { useState } from 'react';

import type { SpreadsheetCell, SpreadsheetView } from '../../../../../../types/spreadsheetApi';
import type { SpreadsheetRange } from '../_lib/spreadsheetRange';
import { SpreadsheetCanvasView } from './SpreadsheetCanvasView';

const cell = (text: string, input = text, numeric = false, bold = false): SpreadsheetCell => ({
  text,
  input,
  numeric,
  bold,
});
const num = (text: string, input = text.replace(/,/g, '')) => cell(text, input, true);
const head = (text: string) => cell(text, text, false, true);
const pad = (rows: (SpreadsheetCell | null)[][], width: number, height: number) =>
  Array.from({ length: height }, (_, row) => Array.from({ length: width }, (_, column) => rows[row]?.[column] ?? null));

const SHEETS = [
  { name: 'Budget', protected: false },
  { name: 'Rates', protected: true },
];

const BUDGET: SpreadsheetView = {
  sheets: SHEETS,
  revision: 3,
  file: { state: 'saved', lossyParts: [] },
  sheet: {
    name: 'Budget',
    protected: false,
    widths: [168, 104, 104, 104, 112, 96],
    heights: Array.from({ length: 12 }, (_, row) => (row === 0 ? 32 : 24)),
    rows: pad(
      [
        [head('Line item'), head('Q1'), head('Q2'), head('Q3'), head('Total'), head('Share')],
        [
          cell('Hosting'),
          num('4,200'),
          num('4,650'),
          num('5,100'),
          num('13,950', '=SUM(B2:D2)'),
          num('31%', '=E2/E$7'),
        ],
        [
          cell('Contractors'),
          num('6,000'),
          num('5,400'),
          num('6,600'),
          num('18,000', '=SUM(B3:D3)'),
          num('40%', '=E3/E$7'),
        ],
        [cell('Software'), num('1,250'), num('1,250'), num('1,400'), num('3,900', '=SUM(B4:D4)'), num('9%', '=E4/E$7')],
        [cell('Travel'), num('2,100'), num('900'), num('1,800'), num('4,800', '=SUM(B5:D5)'), num('11%', '=E5/E$7')],
        [cell('Training'), num('1,300'), num('1,500'), num('1,200'), num('4,000', '=SUM(B6:D6)'), num('9%', '=E6/E$7')],
        [
          head('Total'),
          num('14,850', '=SUM(B2:B6)'),
          num('13,700', '=SUM(C2:C6)'),
          num('16,100', '=SUM(D2:D6)'),
          num('44,650', '=SUM(E2:E6)'),
          num('100%', '=SUM(F2:F6)'),
        ],
        [],
        [cell('Notes'), cell('Q3 travel covers the offsite.')],
      ],
      6,
      12,
    ),
  },
};

const RATES: SpreadsheetView = {
  sheets: SHEETS,
  revision: 3,
  file: { state: 'readOnly', lossyParts: [] },
  sheet: {
    name: 'Rates',
    protected: true,
    widths: [168, 120, 120],
    heights: Array.from({ length: 6 }, () => 24),
    rows: pad(
      [
        [head('Role'), head('Hourly'), head('Daily')],
        [cell('Engineer'), num('120'), num('960', '=B2*8')],
        [cell('Designer'), num('105'), num('840', '=B3*8')],
        [cell('Analyst'), num('90'), num('720', '=B4*8')],
      ],
      3,
      6,
    ),
  },
};

const meta = {
  title: 'Spreadsheet/SpreadsheetCanvasView',
  component: SpreadsheetCanvasView,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex h-[520px] w-full max-w-5xl flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">
          xlsx · Region on, one annotation, one candidate
        </span>
        <SpreadsheetCanvasView
          view={BUDGET}
          annotating="region"
          marks={[
            { row: 4, column: 1, rows: 1, columns: 3, ordinal: 1 },
            { row: 8, column: 1, rows: 1, columns: 1 },
          ]}
        />
      </div>
      <div className="flex h-[520px] w-full max-w-5xl flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">xlsx · editing a formula in place</span>
        <SpreadsheetCanvasView
          view={BUDGET}
          selection={{ row: 6, column: 4, rows: 1, columns: 1 }}
          draft="=SUM(E2:E5)"
        />
      </div>
      <div className="flex h-[360px] w-full max-w-5xl flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">xlsx · protected sheet, read-only</span>
        <SpreadsheetCanvasView view={RATES} selection={{ row: 1, column: 2, rows: 1, columns: 1 }} />
      </div>
      <div className="flex h-[360px] w-full max-w-5xl flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">xlsx · asks before saving</span>
        <SpreadsheetCanvasView
          view={{ ...BUDGET, file: { state: 'consent', lossyParts: ['xl/charts/chart1.xml', 'xl/comments1.xml'] } }}
        />
      </div>
      <div className="flex h-[200px] w-full max-w-5xl flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">xlsx · change refused, could not open</span>
        <SpreadsheetCanvasView
          view={BUDGET}
          selection={{ row: 2, column: 1, rows: 1, columns: 1 }}
          message={{ tone: 'red', text: 'The workbook changed while you were editing. Po reloaded it; try again.' }}
        />
        <SpreadsheetCanvasView state="error" message={{ tone: 'red', text: 'The workbook is larger than 25 MiB.' }} />
      </div>
    </div>
  ),
};

/** Selection and sizes held in local state, so pointer and keyboard behaviour can be tried without a server. */
function InteractiveCanvas() {
  const [view, setView] = useState(BUDGET);
  const [selection, setSelection] = useState<SpreadsheetRange>();
  return (
    <div className="flex h-[520px] w-full max-w-5xl flex-col">
      <SpreadsheetCanvasView
        view={view}
        selection={selection}
        onSelect={(range) => setSelection(range)}
        onResize={(line, index, size) =>
          setView((current) => ({
            ...current,
            sheet: {
              ...current.sheet,
              ...(line === 'column'
                ? { widths: current.sheet.widths.map((width, at) => (at === index ? size : width)) }
                : { heights: current.sheet.heights.map((height, at) => (at === index ? size : height)) }),
            },
          }))
        }
      />
    </div>
  );
}

export const Interactive = {
  render: () => (
    <div className="bg-po-bg p-6">
      <InteractiveCanvas />
    </div>
  ),
};
