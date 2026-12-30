import { Button, Panel, PoNativeProvider } from '@agimon-ai/po-native-components';
import { NATIVE_THEMES } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { ScopedTheme } from 'react-native-unistyles';
const meta = { title: 'Native/Home/OperationalHealth', tags: ['style-system', 'mockup', 'native'] };
export default meta;
function OperationalHealth({ healthy = false, late = false }: { healthy?: boolean; late?: boolean }) {
  const [details, setDetails] = useState(false);
  const theme = NATIVE_THEMES.light;
  const body = { color: theme.colors.text, fontSize: theme.fontSize.base, lineHeight: theme.lineHeightRelaxed.base };
  const heading = { ...body, fontWeight: '600' as const };
  return (
    <ScopedTheme name="light">
      <PoNativeProvider>
        <View style={{ width: '100%', maxWidth: 350, backgroundColor: theme.colors.bg, padding: theme.spacing(4) }}>
          <Panel>
            <View style={{ gap: theme.spacing(2) }}>
              {' '}
              <Text accessibilityRole="header" style={heading}>
                Team health
              </Text>
              <Text style={body}>
                {healthy ? 'Release on track' : 'Release at risk · Build due at ' + (late ? '09:40' : '10:00')}
              </Text>
              {!healthy && (
                <>
                  {details && <Text style={body}>Registry timeout blocks Build, Test and Package.</Text>}{' '}
                  <Button variant="outline" onPress={() => setDetails(!details)}>
                    {details ? 'Hide details' : 'Details'}
                  </Button>
                </>
              )}
            </View>
          </Panel>
        </View>
      </PoNativeProvider>
    </ScopedTheme>
  );
}
export const TileHealthy = { render: () => <OperationalHealth healthy /> };
export const TileShared = { render: () => <OperationalHealth /> };
export const TileOverdue = { render: () => <OperationalHealth late /> };
