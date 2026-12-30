import { useT } from '@agimon-ai/po-core/native';
import { Button, Input, Panel, Tabs, TabsList, TabsTrigger, fontOf } from '@agimon-ai/po-native-components';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { api } from '../../../../../generated/client.native';
import type { EnvironmentSlotProps } from '../../../../types/environmentSlot';
import type {} from '../../../../types/unistyles.native';
import { environmentRows } from './environmentRows';
import { isEnvironmentSlot, useEnvironmentSettings } from './useEnvironmentSettings';
export function EnvironmentPanel(props: unknown) {
  if (!isEnvironmentSlot(props)) return null;
  return <Content {...props} />;
}
function Content(props: EnvironmentSlotProps) {
  const t = useT();
  const m = useEnvironmentSettings(props, t, api.host);
  const a = m.admin;
  const rows = environmentRows(m, t);
  const search = t('environment.settings.search', 'Find a secret or setting');
  const profiles = m.state.status === 'ready' ? m.state.settings.profiles : [];
  return (
    <View style={styles.group}>
      {a.page === 'browse' && !a.inDetail && profiles.length > 0 && (
        <ScrollView horizontal>
          <Tabs
            value={a.id}
            onValueChange={(id) => {
              if (!m.busy) a.onSelectEnvironment(id, profiles.find((p) => p.id === id)?.label);
            }}
          >
            <TabsList>
              {profiles.map((p) => (
                <TabsTrigger key={p.id} value={p.id}>
                  {p.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </ScrollView>
      )}
      {!a.inDetail && (
        <Input
          accessibilityLabel={search}
          placeholder={search}
          value={a.query}
          onChangeText={a.onQueryChange}
          autoCapitalize="none"
          autoCorrect={false}
        />
      )}
      {m.notice && (
        <Text accessibilityRole="alert" style={styles.body}>
          {m.notice.text}
        </Text>
      )}
      {rows.map((row) => (
        <Panel key={row.id ?? row.title} style={styles.row}>
          {!!row.title && <Text style={styles.title}>{row.title}</Text>}
          {row.detail && <Text style={styles.body}>{row.detail}</Text>}
          {row.input && (
            <Input
              accessibilityLabel={row.title}
              disabled={!!m.busy}
              value={row.input.value}
              onChangeText={row.input.change}
            />
          )}
          {row.actions?.map((action) => (
            <Button
              key={action.label}
              size="card"
              variant={action.variant ?? 'outline'}
              disabled={!!m.busy || action.disabled}
              onPress={() => action.run()}
            >
              {action.label}
            </Button>
          ))}
        </Panel>
      ))}
      {!a.inDetail && profiles.length > 0 && (
        <>
          <Text style={styles.body}>{t('environment.settings.browse', 'Browsing does not switch a session.')}</Text>
          <Button size="card" variant="outline" disabled={!!m.busy} onPress={() => a.setPage('catalog')}>
            {t('environment.settings.manage', 'Manage environments')}
          </Button>
        </>
      )}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  group: { gap: theme.spacing(3) },
  row: { padding: theme.spacing(3), gap: theme.spacing(2) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  body: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.text },
}));
