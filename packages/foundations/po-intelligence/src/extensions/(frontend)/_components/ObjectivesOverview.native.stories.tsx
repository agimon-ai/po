import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { ScrollView, useWindowDimensions, View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { overview, report, reportRows } from './objectives.fixtures';
import { ObjectivesRows, ReportScreen } from './ObjectivesSurfaces.native';

/** Waits for the owner's approval: alerts, reports and decisions by team. */
const meta = { title: 'Native/Objectives overview', tags: ['style-system', 'native', 'mockup'] };
export default meta;

function Phone({ dark = false, children }: { dark?: boolean; children: ReactNode }) {
  const { height, width } = useWindowDimensions();
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  return (
    <PoNativeProvider>
      <View style={{ height, width }}>{children}</View>
    </PoNativeProvider>
  );
}
const List = ({ dark }: { dark?: boolean }) => (
  <Phone {...(dark ? { dark } : {})}>
    <ScrollView contentContainerStyle={{ padding: 16 }}>
      <ObjectivesRows list={overview} onOpen={() => undefined} />
    </ScrollView>
  </Phone>
);

export const Overview = { render: () => <List /> };
export const OverviewDark = { render: () => <List dark /> };
export const ReportDark = {
  render: () => (
    <Phone dark>
      <ReportScreen report={report} rows={reportRows} positions={overview.positions} />
    </Phone>
  ),
};
