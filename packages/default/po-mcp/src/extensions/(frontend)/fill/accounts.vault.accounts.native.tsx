import { defineFill, useT } from '@agimon-ai/po-core/native';
import { Button, Panel, fontOf } from '@agimon-ai/po-native-components';
import { Linking, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import { type Accounts, isAccounts, useVaultAccounts } from './_components/useVaultAccounts';
function Rows(props: Accounts) {
  const { note, rows, busy } = useVaultAccounts(props, useT());
  if (note) return <Text style={styles.body}>{note}</Text>;
  return (
    <>
      {rows?.map((row) => (
        <Panel key={row.server.name} style={styles.row}>
          <Text style={styles.label}>{row.title}</Text>
          <Text style={styles.body}>{row.detail}</Text>
          {row.impact && <Text style={styles.body}>{row.impact}</Text>}
          {row.actions.map((action) => (
            <Button
              size="card"
              key={action.label}
              disabled={busy}
              variant="outline"
              onPress={'url' in action ? () => void Linking.openURL(action.url) : action.run}
            >
              {action.label}
            </Button>
          ))}
        </Panel>
      ))}
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  row: { padding: theme.spacing(3), gap: theme.spacing(2) },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.dim,
  },
}));
export default defineFill({
  slot: 'vault.accounts',
  id: 'accounts',
  component: (props: unknown) =>
    isAccounts(props) ? <Rows key={JSON.stringify([props.workspace.id, props.environmentId])} {...props} /> : null,
});
