/*
 * Plain CSF objects; the style-system renderer resolves the default export by looking for a bare
 * `const meta`. The phone spreadsheet canvas in each state it shows. Render with
 * `-a packages/clients/po-native`. Approved 2026-11-24 (.build/style-review/po-spreadsheet/approved-20261124).
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ComponentProps, ReactNode } from 'react';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import type { SpreadsheetCell, SpreadsheetView } from '../../../../../../types/spreadsheetApi';
import { SpreadsheetCanvasViewNative } from './SpreadsheetCanvasView.native';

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
    widths: [120, 88, 88, 88],
    heights: Array.from({ length: 9 }, () => 24),
    rows: pad(
      [
        [head('Line item'), head('Q1'), head('Q2'), head('Total')],
        [cell('Hosting'), num('4,200'), num('4,650'), num('8,850', '=SUM(B2:C2)')],
        [cell('Contractors'), num('6,000'), num('5,400'), num('11,400', '=SUM(B3:C3)')],
        [cell('Software'), num('1,250'), num('1,250'), num('2,500', '=SUM(B4:C4)')],
        [cell('Travel'), num('2,100'), num('900'), num('3,000', '=SUM(B5:C5)')],
        [head('Total'), num('13,550', '=SUM(B2:B5)'), num('12,200', '=SUM(C2:C5)'), num('25,750', '=SUM(D2:D5)')],
      ],
      4,
      9,
    ),
  },
};

const RATES: SpreadsheetView = {
  ...BUDGET,
  sheet: {
    name: 'Rates',
    protected: true,
    widths: [120, 88, 88],
    heights: Array.from({ length: 5 }, () => 24),
    rows: pad(
      [
        [head('Role'), head('Hourly'), head('Daily')],
        [cell('Engineer'), num('120'), num('960', '=B2*8')],
        [cell('Designer'), num('105'), num('840', '=B3*8')],
      ],
      3,
      5,
    ),
  },
};

const RICH: SpreadsheetView = {
  ...BUDGET,
  file: { state: 'consent', lossyParts: ['xl/comments1.xml', 'xl/drawings/drawing1.xml'] },
};

/** iPhone 17 Pro in points, so the grid scrolls the way it will on the phone. */
function PhoneFrame({ children, scheme }: { children: ReactNode; scheme: 'light' | 'dark' }) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>{children}</View>
    </PoNativeProvider>
  );
}

const Canvas = ({
  scheme = 'dark',
  ...props
}: ComponentProps<typeof SpreadsheetCanvasViewNative> & { scheme?: 'light' | 'dark' }) => (
  <PhoneFrame scheme={scheme}>
    <SpreadsheetCanvasViewNative {...props} />
  </PhoneFrame>
);

const B2 = { row: 1, column: 1 };

const meta = {
  title: 'Spreadsheet/SpreadsheetCanvasView native',
  component: SpreadsheetCanvasViewNative,
  tags: ['style-system', 'native'],
};

export default meta;
export const Playground = { render: () => <Canvas view={BUDGET} selection={B2} /> };
export const PlainLight = { render: () => <Canvas scheme="light" view={BUDGET} selection={B2} /> };
export const Editing = { render: () => <Canvas view={BUDGET} selection={B2} draft="4,800" /> };
export const Saving = {
  render: () => <Canvas view={BUDGET} selection={B2} busy message={{ tone: 'dim', text: 'Saving B2…' }} />,
};
export const Conflict = {
  render: () => (
    <Canvas
      view={BUDGET}
      selection={B2}
      message={{ tone: 'red', text: 'The workbook changed while you were editing. Po reloaded it; try again.' }}
    />
  ),
};
export const Protected = { render: () => <Canvas view={RATES} /> };
export const Consent = { render: () => <Canvas view={RICH} selection={B2} /> };
export const Loading = { render: () => <Canvas state="loading" /> };
export const Failed = {
  render: () => <Canvas state="error" message={{ tone: 'red', text: 'The workbook is larger than 25 MiB.' }} />,
};
