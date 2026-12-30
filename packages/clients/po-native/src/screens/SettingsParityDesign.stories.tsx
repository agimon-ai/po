/*
 * Design target for Settings at web parity: the tab is a grouped list of the web's sections, and each
 * section opens as a pushed screen. The phone changes what the web changes, except remote-access
 * settings and pairing codes, which stay on the computer. Mockup only: runtime code never imports it.
 */
import {
  ActivityIcon,
  Badge,
  Button,
  ChevronRightIcon,
  Dot,
  fontOf,
  GearIcon,
  HomeIcon,
  Input,
  LockIcon,
  MessageIcon,
  PaletteIcon,
  Panel,
  SectionLabel,
  SparklesIcon,
  WorkflowIcon,
  WrenchIcon,
  type IconProps,
} from '@agimon-ai/po-native-components';
import type { ComponentType, ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { TabBar } from '../components/TabBar';
import { type DesignScheme, PhoneFrame } from './designFrame';

const TABS = [
  { key: 'home', label: 'Home', Icon: HomeIcon },
  { key: 'sessions', label: 'Sessions', Icon: MessageIcon },
  { key: 'settings', label: 'Settings', Icon: GearIcon },
];

function Group({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <View style={styles.group}>
      <View style={styles.groupHead}>
        <SectionLabel>{label}</SectionLabel>
        {hint ? <Text style={styles.groupHint}>{hint}</Text> : null}
      </View>
      <Panel style={styles.card}>{children}</Panel>
    </View>
  );
}

/** A row that opens a section: icon, title, the current value in one quiet line, chevron. */
function NavRow({
  Icon,
  title,
  value,
  trailing,
  last = false,
}: {
  Icon?: ComponentType<IconProps>;
  title: string;
  value?: ReactNode;
  trailing?: ReactNode;
  last?: boolean;
}) {
  return (
    <View style={[styles.row, !last && styles.divider]}>
      {Icon ? <Icon size={18} color="dim" /> : null}
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {typeof value === 'string' ? <Text style={styles.rowValue}>{value}</Text> : value}
      </View>
      {trailing}
      <ChevronRightIcon size={16} color="faint" />
    </View>
  );
}

/** A row on a section screen: title and hint on the left, the control on the right. */
function Row({
  title,
  description,
  leading,
  children,
  last = false,
}: {
  title: string;
  description?: ReactNode;
  leading?: ReactNode;
  children?: ReactNode;
  last?: boolean;
}) {
  return (
    <View style={[styles.row, !last && styles.divider]}>
      {leading}
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {typeof description === 'string' ? <Text style={styles.rowValue}>{description}</Text> : description}
      </View>
      {children}
    </View>
  );
}

/** Something only the computer may change: said once, quietly, with a lock rather than a disabled control. */
function OnComputer({ children }: { children: string }) {
  return (
    <View style={styles.onComputer}>
      <LockIcon size={14} color="dim" />
      <Text style={styles.onComputerText}>{children}</Text>
    </View>
  );
}

/** `scrolled` shows the lower half of the list, as after a swipe up; a mockup cannot scroll itself. */
function Root({ scheme, scrolled = false }: { scheme?: DesignScheme; scrolled?: boolean }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <ScrollView contentContainerStyle={[styles.rootContent, scrolled && styles.scrolled]}>
          <View style={styles.header}>
            <Text style={styles.title} accessibilityRole="header">
              Settings
            </Text>
            <Text style={styles.lede}>How Po works on your computer, and on this phone.</Text>
          </View>

          <Group label="General">
            <NavRow Icon={SparklesIcon} title="Providers" value="3 connected" />
            <NavRow Icon={PaletteIcon} title="Appearance" value="System theme · Advanced layout" />
            <NavRow
              Icon={MessageIcon}
              title="Notifications"
              value="Not on this phone yet. Alerts show inside the app."
            />
            <NavRow Icon={ActivityIcon} title="Images" value="Resize to 2000 px" />
            <NavRow
              Icon={LockIcon}
              title="Remote control"
              value={
                <View style={styles.inline}>
                  <Dot tone="green" />
                  <Text style={styles.rowValue}>On · po-host.example.test</Text>
                </View>
              }
            />
            <NavRow Icon={WrenchIcon} title="Plugins" value="14 installed" last />
          </Group>

          <Group label="From plugins">
            <NavRow Icon={WorkflowIcon} title="Workflows" value="2 settings" />
            <NavRow Icon={ActivityIcon} title="Voice" value="Narration on" last />
          </Group>

          <Group label="Workspaces" hint="Defaults for each repository">
            <NavRow title="sample-site" value="Advanced layout · 3 plugin settings" />
            <NavRow title="agimon-site" value="Uses the computer values" last />
          </Group>

          <Group label="This phone">
            <Row title="iPhone" description="Paired with Vuong's MacBook Pro" leading={<Dot tone="green" />}>
              <Text style={styles.connected}>Connected</Text>
            </Row>
            <Row title="Forget this computer" description="This phone stops reaching Po until you pair it again." last>
              <Button variant="danger-outline" size="sm">
                Forget
              </Button>
            </Row>
          </Group>
        </ScrollView>
        <TabBar items={TABS} activeKey="settings" onSelect={() => undefined} />
      </View>
    </PhoneFrame>
  );
}

/** A pushed section screen under the native stack header. */
function SectionScreen({
  scheme,
  title,
  lede,
  overlay,
  children,
}: {
  scheme?: DesignScheme;
  title: string;
  lede: string;
  /** A sheet presented over the screen. */
  overlay?: ReactNode;
  children: ReactNode;
}) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <View style={styles.stackHeader}>
          <View style={styles.back}>
            <View style={styles.backChevron}>
              <ChevronRightIcon size={18} color="green" />
            </View>
            <Text style={styles.backText}>Settings</Text>
          </View>
          <Text style={styles.stackTitle}>{title}</Text>
          <View style={styles.back} />
        </View>
        <ScrollView contentContainerStyle={styles.sectionContent}>
          <Text style={styles.lede}>{lede}</Text>
          {children}
        </ScrollView>
        {overlay}
      </View>
    </PhoneFrame>
  );
}

function RemoteControl({ scheme }: { scheme?: DesignScheme }) {
  return (
    <SectionScreen
      scheme={scheme}
      title="Remote control"
      lede="Reach this Po from your phone or another computer. Turning access on and pairing happen on your computer."
    >
      <Group label="Remote access">
        <Row title="Remote access" description="On · reachable at po-host.example.test" leading={<Dot tone="green" />}>
          <Button variant="danger-outline" size="sm">
            Turn off
          </Button>
        </Row>
        <Row title="Tunnel" description="Named tunnel · po" last />
      </Group>
      <OnComputer>Tunnel settings and pairing codes change on your computer only.</OnComputer>

      <Group label="Trusted devices">
        <Row title="iPhone" description="Last seen just now">
          <Badge tone="green">This phone</Badge>
        </Row>
        <Row title="iPad" description="Last seen yesterday" last>
          <Button variant="danger-outline" size="sm">
            Revoke
          </Button>
        </Row>
      </Group>

      <Group label="Session MCP" hint="Let ChatGPT or another MCP client work inside one live Po session.">
        <Row title="ChatGPT" description="Signed URL · Refactor billing" last>
          <Button variant="danger-outline" size="sm">
            Revoke
          </Button>
        </Row>
      </Group>
      <OnComputer>New clients are created on your computer, so their key never leaves it.</OnComputer>
    </SectionScreen>
  );
}

function Providers({ scheme, overlay }: { scheme?: DesignScheme; overlay?: ReactNode }) {
  return (
    <SectionScreen
      scheme={scheme}
      overlay={overlay}
      title="Providers"
      lede="Connect the model providers Po can work with. Sign in once and every session on your computer can use it. Credentials stay on your computer."
    >
      <Group label="Po features" hint="Image generation, Web search, and Voice share one ChatGPT sign-in.">
        <Row
          title="ChatGPT"
          description="Signed in with OAuth, saved on your computer"
          leading={<Dot tone="green" />}
          last
        >
          <Button variant="ghost" size="sm">
            Sign out
          </Button>
        </Row>
      </Group>

      <Group label="Connected">
        <Row
          title="Anthropic"
          description="Signed in with OAuth, saved on your computer"
          leading={<Dot tone="green" />}
        >
          <Button variant="ghost" size="sm">
            Sign out
          </Button>
        </Row>
        <Row
          title="OpenAI"
          description={
            <Text style={styles.rowValue}>
              Using the key in <Text style={styles.mono}>OPENAI_API_KEY</Text>
            </Text>
          }
          leading={<Dot tone="green" />}
          last
        >
          <Text style={styles.rowValue}>Set by your environment</Text>
        </Row>
      </Group>

      <Group label="Available" hint="3 of 24 connected">
        <View style={styles.search}>
          <Input variant="bare" placeholder="Search providers" accessibilityLabel="Search providers" />
        </View>
        <Row title="Google Gemini" description={<Text style={styles.mono}>google</Text>}>
          <Button variant="ghost" size="sm">
            Sign in
          </Button>
        </Row>
        <Row title="Mistral" description={<Text style={styles.mono}>mistral</Text>}>
          <Button variant="ghost" size="sm">
            Add API key
          </Button>
        </Row>
        <Row title="Groq" description={<Text style={styles.mono}>groq</Text>} last>
          <Button variant="ghost" size="sm">
            Add API key
          </Button>
        </Row>
      </Group>
    </SectionScreen>
  );
}

/** The sign-in sheet over Providers: the provider's redirect cannot land on the phone, so the code is pasted. */
function SignIn({ scheme }: { scheme?: DesignScheme }) {
  return <Providers scheme={scheme} overlay={<SignInSheet />} />;
}

function SignInSheet() {
  return (
    <>
      <View style={styles.scrim} />
      <View style={styles.sheet}>
        <View style={styles.grabber} />
        <View style={styles.sheetHead}>
          <Text style={styles.sheetTitle}>Sign in to Anthropic</Text>
          <Text style={styles.rowValue}>OAuth</Text>
        </View>
        <View style={styles.step}>
          <Text style={styles.stepNumber}>1</Text>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>Approve Po in your browser</Text>
            <Text style={styles.rowValue}>Anthropic opens in Safari. Sign in and allow access.</Text>
          </View>
          <Button variant="outline" size="sm">
            Open
          </Button>
        </View>
        <View style={styles.step}>
          <Text style={styles.stepNumber}>2</Text>
          <View style={styles.rowText}>
            <Text style={styles.rowTitle}>Paste the address it ends on</Text>
            <Text style={styles.rowValue}>
              The last page will not load on this phone. Copy the whole address from the address bar and paste it here.
            </Text>
          </View>
        </View>
        <Input placeholder="http://localhost:54545/callback?code=…" accessibilityLabel="Sign-in address" />
        <View style={styles.sheetActions}>
          <Button variant="outline" size="md">
            Cancel
          </Button>
          <View style={styles.flex}>
            <Button variant="primary" size="md">
              Continue with Face ID
            </Button>
          </View>
        </View>
        <Text style={styles.footnote}>The credential is saved on your computer, never on this phone.</Text>
      </View>
    </>
  );
}

export const meta = {
  title: 'Native/Design/Settings Parity',
  component: Root,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <Root /> };
export const RootLight = { render: () => <Root scheme="light" /> };
export const RootScrolledDark = { render: () => <Root scrolled /> };
export const RootScrolledLight = { render: () => <Root scheme="light" scrolled /> };
export const RemoteControlDark = { render: () => <RemoteControl /> };
export const RemoteControlLight = { render: () => <RemoteControl scheme="light" /> };
export const ProvidersDark = { render: () => <Providers /> };
export const ProvidersLight = { render: () => <Providers scheme="light" /> };
export const SignInDark = { render: () => <SignIn /> };
export const SignInLight = { render: () => <SignIn scheme="light" /> };

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base' | 'lg' | '3xl', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    screen: { flex: 1, backgroundColor: theme.colors.bg },
    flex: { flex: 1 },
    rootContent: {
      gap: theme.spacing(7),
      paddingHorizontal: theme.spacing(4),
      paddingTop: 62 + theme.spacing(6),
      paddingBottom: 120,
    },
    scrolled: { marginTop: -560 },
    sectionContent: {
      gap: theme.spacing(5),
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(4),
      paddingBottom: theme.spacing(10),
    },
    header: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(1) },
    title: { ...text('3xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    lede: {
      ...text('base', theme.colors.dim),
      lineHeight: theme.lineHeightRelaxed.base,
      paddingHorizontal: theme.spacing(1),
    },
    group: { gap: theme.spacing(2) },
    groupHead: { gap: theme.spacing(1), paddingHorizontal: theme.spacing(1) },
    groupHint: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    card: { padding: 0, overflow: 'hidden' },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
      minHeight: 44,
    },
    divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
    rowText: { flex: 1, minWidth: 0, gap: 2 },
    rowTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    rowValue: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    mono: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono) },
    inline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    connected: text('sm', theme.colors.green),
    onComputer: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(1),
      marginTop: -theme.spacing(2),
    },
    onComputerText: { ...text('sm', theme.colors.dim), flex: 1 },
    stackHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingTop: 62,
      paddingHorizontal: theme.spacing(2),
      paddingBottom: theme.spacing(2),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    back: { flexDirection: 'row', alignItems: 'center', width: 96 },
    backChevron: { transform: [{ rotate: '180deg' }] },
    backText: text('lg', theme.colors.green),
    stackTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    search: {
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: theme.colors.deep, opacity: 0.6 },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      gap: theme.spacing(4),
      paddingHorizontal: theme.spacing(5),
      paddingTop: theme.spacing(2),
      paddingBottom: theme.spacing(10),
      backgroundColor: theme.colors.panel,
      borderTopLeftRadius: 16,
      borderTopRightRadius: 16,
    },
    grabber: {
      alignSelf: 'center',
      width: 36,
      height: 5,
      borderRadius: 3,
      backgroundColor: theme.colors.border,
    },
    sheetHead: { gap: 2 },
    sheetTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    step: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(3) },
    stepNumber: {
      ...text('sm', theme.colors.green),
      fontWeight: theme.fontWeight.semibold,
      width: 22,
      height: 22,
      borderRadius: 11,
      borderWidth: 1.5,
      borderColor: theme.colors.green,
      textAlign: 'center',
      lineHeight: 19,
    },
    sheetActions: { flexDirection: 'row', gap: theme.spacing(3) },
    footnote: { ...text('sm', theme.colors.dim), textAlign: 'center' },
  };
});
