import { Button, fontOf, GlobeIcon, LockIcon, MonitorIcon, Panel, SectionLabel } from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { GrantNotice, SignInAsk } from '../components/GrantNotice';
import { PhoneFrame } from './designFrame';

const noop = () => undefined;
export const meta = { title: 'Native/Design/Grants', tags: ['style-system', 'mockup', 'native'] };
export default meta;
export const Playground = {
  render: () => (
    <PhoneFrame scheme="light">
      <View style={{ padding: 16 }}>
        <GrantNotice onRenew={noop} />
      </View>
    </PhoneFrame>
  ),
};
export const Dark = {
  render: () => (
    <PhoneFrame scheme="dark">
      <View style={{ padding: 16 }}>
        <GrantNotice onRenew={noop} />
      </View>
    </PhoneFrame>
  ),
};
export const Renewing = {
  render: () => (
    <PhoneFrame scheme="light">
      <View style={{ padding: 16 }}>
        <GrantNotice busy onRenew={noop} />
      </View>
    </PhoneFrame>
  ),
};
export const Retry = {
  render: () => (
    <PhoneFrame scheme="light">
      <View style={{ padding: 16 }}>
        <GrantNotice
          notice="Permission could not be renewed. You can try again whenever you are ready."
          onRenew={noop}
        />
      </View>
    </PhoneFrame>
  ),
};
/** Storyboard v4, 1b: Home on a phone paired without an account. */
export const SignInAskLight = {
  render: () => (
    <PhoneFrame scheme="light">
      <View style={{ padding: 16 }}>
        <SignInAsk onSignIn={noop} />
      </View>
    </PhoneFrame>
  ),
};
export const SignInAskDark = {
  render: () => (
    <PhoneFrame scheme="dark">
      <View style={{ padding: 16 }}>
        <SignInAsk onSignIn={noop} />
      </View>
    </PhoneFrame>
  ),
};

// Additive preview targets. Runtime notices and the earlier fixtures are unchanged.
const RENEWING_PERMISSION = 'Renewing permission';
const signInTarget = {
  icon: <GlobeIcon size={20} color="magenta" />,
  title: 'Keep your sessions close',
  description: 'Sign in with Po. Your paired computers keep working.',
  action: 'Sign in with Po',
};
const permissionTarget = {
  icon: <LockIcon size={20} color="magenta" />,
  title: 'Pick up shared work',
  description: 'Renew permission for the part on another host. Work here can continue.',
  action: 'Renew permission',
};
const connectionTarget = {
  icon: <MonitorIcon size={20} color="magenta" />,
  title: 'Reconnect to Studio Mac',
  description: 'This phone is still paired. Restore the connection when you are ready.',
  action: 'Restore connection',
};

function ReminderTarget({
  icon,
  title,
  description,
  action,
  busy = false,
  notice,
  onAction = noop,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action: string;
  busy?: boolean;
  notice?: string;
  onAction?: () => void;
}) {
  return (
    <Panel style={reminderStyles.card}>
      <View style={reminderStyles.header}>
        <View style={reminderStyles.icon} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {icon}
        </View>
        <View style={reminderStyles.copy}>
          <Text accessibilityRole="header" style={reminderStyles.title}>
            {title}
          </Text>
          <Text style={reminderStyles.body}>{description}</Text>
        </View>
      </View>
      {notice ? (
        <Text accessibilityRole="alert" accessibilityLiveRegion="polite" style={reminderStyles.error}>
          {notice}
        </Text>
      ) : null}
      <Button
        variant="success"
        size="lg"
        loading={busy}
        loadingLabel={RENEWING_PERMISSION}
        style={reminderStyles.action}
        onPress={onAction}
      >
        {busy ? RENEWING_PERMISSION : action}
      </Button>
    </Panel>
  );
}

function ReminderPreview({ scheme = 'light' }: { scheme?: 'light' | 'dark' }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={reminderStyles.screen}>
        <SectionLabel>Alternative reminder states</SectionLabel>
        <ReminderTarget {...signInTarget} />
        <ReminderTarget {...permissionTarget} />
        <ReminderTarget {...connectionTarget} />
      </View>
    </PhoneFrame>
  );
}

export const ReminderFamily = { render: () => <ReminderPreview /> };
export const ReminderFamilyDark = { render: () => <ReminderPreview scheme="dark" /> };
export const ReminderRenewing = {
  render: () => (
    <PhoneFrame scheme="light">
      <View style={reminderStyles.screen}>
        <ReminderTarget {...permissionTarget} busy />
      </View>
    </PhoneFrame>
  ),
};
export const ReminderRetry = {
  render: () => (
    <PhoneFrame scheme="light">
      <View style={reminderStyles.screen}>
        <ReminderTarget {...permissionTarget} notice="Permission could not be renewed. Try again when you are ready." />
      </View>
    </PhoneFrame>
  ),
};
export const ReminderLongContent = {
  render: () => (
    <PhoneFrame scheme="light" width={320}>
      <View style={reminderStyles.screen}>
        <ReminderTarget
          {...connectionTarget}
          title="Reconnect to Studio Mac in the shared research workspace"
          description="This phone is still paired with your computer. Restore the connection whenever you are ready; the work on your other connected computers can continue."
        />
      </View>
    </PhoneFrame>
  ),
};

function InteractiveReminder() {
  const [presses, setPresses] = useState(0);
  return (
    <PhoneFrame scheme="light">
      <View style={reminderStyles.screen}>
        <ReminderTarget {...permissionTarget} onAction={() => setPresses((value) => value + 1)} />
        <Text accessibilityLiveRegion="polite" style={reminderStyles.body}>
          Preview action count: {presses}. No permission is changed.
        </Text>
      </View>
    </PhoneFrame>
  );
}

export const ReminderInteractive = { render: () => <InteractiveReminder /> };

const reminderStyles = StyleSheet.create((theme) => ({
  screen: { flex: 1, gap: theme.spacing(4), padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  card: {
    gap: theme.spacing(4),
    padding: theme.spacing(5),
    borderRadius: theme.borderRadius.lg,
    borderColor: theme.colors['border-soft'],
  },
  header: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(3) },
  icon: {
    width: theme.spacing(10),
    height: theme.spacing(10),
    borderRadius: theme.borderRadius.lg,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors['tint-magenta'],
  },
  copy: { flex: 1, gap: theme.spacing(2) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.dim,
  },
  action: { alignSelf: 'stretch', minHeight: theme.spacing(11) },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.red,
  },
}));
