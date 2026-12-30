import {
  Button,
  Input,
  Panel,
  PoNativeProvider,
  Tabs,
  TabsList,
  TabsTrigger,
  fontOf,
} from '@agimon-ai/po-native-components';
import { ScrollView, View, Text } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../types/unistyles.native';
import { environments, type Step, useJourney } from './vaultJourney.fixture';
function Target({ initial, light = false }: { initial: Step; light?: boolean }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(light ? 'light' : 'dark');
  const { screen, step, browsing, environment, setEnvironment, value, setValue, navigate, rows, disabled, search } =
    useJourney(initial);
  return (
    <PoNativeProvider>
      <ScrollView style={styles.phone} contentContainerStyle={styles.page} key={step}>
        <Text style={styles.body}>{screen.scope}</Text>
        <Text accessibilityRole="header" style={styles.heading}>
          {screen.title}
        </Text>
        {browsing && (
          <Tabs value={environment} onValueChange={setEnvironment}>
            <TabsList>
              {environments.map((name) => (
                <TabsTrigger key={name} value={name}>
                  {name}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}
        {screen.field && (
          <View style={styles.group}>
            <Text style={styles.label}>{screen.field}</Text>
            <Input
              accessibilityLabel={screen.field}
              secureTextEntry={step === 'Override'}
              value={value}
              onChangeText={setValue}
            />
          </View>
        )}
        {rows.map(([name, detail, action]) => (
          <Panel key={name + detail} style={styles.row}>
            <Text style={styles.label}>{name}</Text>
            <Text style={styles.body}>{detail}</Text>
            {action && (
              <Button size="card" variant={action[2] ?? 'outline'} onPress={() => navigate(action[1], name)}>
                {action[0]}
              </Button>
            )}
          </Panel>
        ))}
        {search && !rows.length && <Text style={styles.body}>No matches. Try a different search.</Text>}
        {screen.note && <Text style={styles.body}>{screen.note}</Text>}
        {screen.actions?.map(([label, next, variant]) => (
          <Button
            key={label}
            size="card"
            variant={variant ?? 'outline'}
            disabled={disabled && variant === 'primary'}
            onPress={() => navigate(next)}
          >
            {label}
          </Button>
        ))}
      </ScrollView>
    </PoNativeProvider>
  );
}
const styles = StyleSheet.create((theme) => ({
  phone: { width: 393, height: 852, backgroundColor: theme.colors.bg },
  page: { padding: theme.spacing(4), gap: theme.spacing(3) },
  group: { gap: theme.spacing(2) },
  row: { padding: theme.spacing(3), gap: theme.spacing(2) },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xl,
    fontWeight: '600',
    color: theme.colors.hi,
  },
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
const meta = {
  title: 'Vault/Environment journey (native)',
  component: Target,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Target initial="Vault" /> };
export const Light = { render: () => <Target initial="Vault" light /> };
export const Directory = { render: () => <Target initial="Directory" /> };
export const Catalog = { render: () => <Target initial="Catalog" /> };
export const Create = { render: () => <Target initial="Create" /> };
export const Region = { render: () => <Target initial="Region" /> };
export const Override = { render: () => <Target initial="Override" /> };
export const Offline = { render: () => <Target initial="Offline" /> };
export const Conflict = { render: () => <Target initial="Conflict" /> };
export const Grant = { render: () => <Target initial="Grant" /> };
export const ActiveGrant = { render: () => <Target initial="ActiveGrant" /> };
export const Attention = { render: () => <Target initial="Attention" /> };
export const Resolved = { render: () => <Target initial="Resolved" /> };
export const Admin = { render: () => <Target initial="Admin" /> };
export const Menu = { render: () => <Target initial="Menu" /> };
export const Switch = { render: () => <Target initial="Switch" /> };
export const Checking = { render: () => <Target initial="Checking" /> };
export const Busy = { render: () => <Target initial="Busy" /> };
export const Workspace = { render: () => <Target initial="Workspace" /> };
export const Credentials = { render: () => <Target initial="Credentials" /> };
export const Accounts = { render: () => <Target initial="Accounts" /> };
export const Unverified = { render: () => <Target initial="Unverified" /> };
export const Login = { render: () => <Target initial="Login" /> };
export const Refresh = { render: () => <Target initial="Refresh" /> };
export const Run = { render: () => <Target initial="Run" /> };
export const Removal = { render: () => <Target initial="Removal" /> };
export const Scheduled = { render: () => <Target initial="Scheduled" /> };
