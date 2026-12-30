import { defineFill, t, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Button } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import { healthModel, type HealthProps } from '../_lib/healthModel';
function OperationalHealth({ homeSnapshot }: WebPluginSlotProps & HealthProps) {
  const [open, setOpen] = useState(false);
  const { rows, summary } = healthModel(homeSnapshot, t);
  const { theme } = useUnistyles();
  const body = { color: theme.colors.text, fontSize: theme.fontSize.base, lineHeight: theme.lineHeightRelaxed.base };
  return (
    <>
      <Text accessibilityRole="header" style={{ ...body, fontWeight: '600' }}>
        {t('intelligence.health.title', 'Team health')}
      </Text>
      <Text style={body}>{summary}</Text>
      {open &&
        rows.map((row) => (
          <Text style={body} key={row.id}>
            {row.detail}
          </Text>
        ))}
      {rows.length > 0 && (
        <Button variant="outline" onPress={() => setOpen(!open)}>
          {open ? t('intelligence.health.hide', 'Hide details') : t('intelligence.health.details', 'Details')}
        </Button>
      )}
    </>
  );
}
export default defineFill({
  slot: 'dashboard-tiles',
  id: 'operational-health',
  order: 12,
  data: {
    version: 1,
    get title() {
      return t('intelligence.health.title', 'Team health');
    },
    size: 'wide',
    surfaces: ['home'],
    homeSection: 'health',
  },
  component: OperationalHealth,
});
