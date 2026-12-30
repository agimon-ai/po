/*
 * Design target for the rest of Settings at web parity: every General page, the package pages any plugin
 * contributes, and the Workspaces area with its defaults, plugin pages, Git remote and MCP servers.
 * Fields use the kit's Select (a row that opens a sheet of options) and Switch (the platform switch).
 * Desktop-only pages (computer use) never appear. Mockup only: runtime
 * code never imports it.
 */
import {
  ActivityIcon,
  Badge,
  BranchIcon,
  Button,
  CheckIcon,
  ChevronRightIcon,
  Dot,
  FolderIcon,
  fontOf,
  GearIcon,
  HomeIcon,
  Input,
  LightbulbIcon,
  LockIcon,
  MessageIcon,
  PaletteIcon,
  Panel,
  SectionLabel,
  SegmentedControl,
  Select,
  type SelectOption,
  SparklesIcon,
  Switch,
  TaskIcon,
  WorkflowIcon,
  WrenchIcon,
  type IconProps,
} from '@agimon-ai/po-native-components';
import { BUILTIN_THEMES } from '@agimon-ai/po-theme';
import type { ComponentType, ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { TabBar } from '../components/TabBar';
import { type DesignScheme, PhoneFrame } from './designFrame';
import { OriginBadge } from './SettingsFields';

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

/** A select field: the kit Select on the right; tapping opens the options sheet. */
function SelectRow({
  title,
  value,
  placeholder = false,
  options,
  clearLabel,
  open = false,
  badge,
  last = false,
}: {
  title: string;
  value: string;
  placeholder?: boolean;
  options?: SelectOption[];
  clearLabel?: string;
  open?: boolean;
  badge?: ReactNode;
  last?: boolean;
}) {
  return (
    <View style={[styles.row, !last && styles.divider]}>
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {badge}
      </View>
      <Select
        title={title}
        options={options ?? [{ value, label: value }]}
        value={placeholder ? undefined : value}
        placeholder={value}
        onValueChange={() => undefined}
        clearLabel={clearLabel}
        onClear={clearLabel ? () => undefined : undefined}
        defaultOpen={open}
      />
    </View>
  );
}

/** A switch field: the kit Switch, jade when on. */
function SwitchRow({
  title,
  description,
  value,
  last = false,
}: {
  title: string;
  description?: string;
  value: boolean;
  last?: boolean;
}) {
  return (
    <Row title={title} description={description} last={last}>
      <Switch value={value} onValueChange={() => undefined} accessibilityLabel={title} />
    </Row>
  );
}

/** A text or number field: label over a full-width input, because values like paths run long. */
function FieldRow({
  title,
  detail,
  value,
  placeholder,
  mono = false,
  badge,
  trailing,
  last = false,
}: {
  title: string;
  detail?: string;
  value?: string;
  placeholder?: string;
  mono?: boolean;
  badge?: ReactNode;
  trailing?: ReactNode;
  last?: boolean;
}) {
  return (
    <View style={[styles.field, !last && styles.divider]}>
      <View style={styles.inline}>
        <Text style={[styles.rowTitle, styles.flex]}>{title}</Text>
        {badge}
      </View>
      <View style={styles.inline}>
        <View style={styles.flex}>
          <Input
            value={value}
            placeholder={placeholder}
            accessibilityLabel={title}
            style={mono ? styles.monoInput : undefined}
          />
        </View>
        {trailing}
      </View>
      {detail ? <Text style={styles.rowValue}>{detail}</Text> : null}
    </View>
  );
}

/** One choice of a `presentation: 'cards'` select: title, detail, and a tick on the chosen one. */
function CardOption({
  title,
  detail,
  selected = false,
  last = false,
}: {
  title: string;
  detail?: ReactNode;
  selected?: boolean;
  last?: boolean;
}) {
  return (
    <View style={[styles.row, styles.cardOption, !last && styles.divider]}>
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, selected && styles.selectedTitle]}>{title}</Text>
        {typeof detail === 'string' ? <Text style={styles.rowValue}>{detail}</Text> : detail}
      </View>
      <View style={styles.tick}>{selected ? <CheckIcon size={18} color="green" /> : null}</View>
    </View>
  );
}

function OnComputer({ children }: { children: string }) {
  return (
    <View style={styles.onComputer}>
      <LockIcon size={14} color="dim" />
      <Text style={styles.onComputerText}>{children}</Text>
    </View>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <Text style={styles.note}>{children}</Text>;
}

/** Unsaved edits on a package page: pinned above the home indicator until saved or discarded. */
function SaveBar({ count }: { count: number }) {
  return (
    <View style={styles.saveBar}>
      <Dot tone="magenta" />
      <Text style={[styles.rowValue, styles.flex]}>
        {count} unsaved {count === 1 ? 'change' : 'changes'}
      </Text>
      <Button variant="ghost" size="sm">
        Discard
      </Button>
      <Button variant="primary" size="sm">
        Save
      </Button>
    </View>
  );
}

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
            <NavRow Icon={PaletteIcon} title="Appearance" value="Follows this phone · Advanced layout" />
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
            <NavRow Icon={WrenchIcon} title="Plugins" value="14 installed" />
            <NavRow Icon={TaskIcon} title="Metrics" value="4.2M tokens this week" last />
          </Group>

          <Group label="From plugins">
            <NavRow Icon={MessageIcon} title="Voice" value="New sessions start with daily work" />
            <NavRow Icon={LightbulbIcon} title="Planning" value="Plan mode uses claude-opus-5-5" />
            <NavRow Icon={WorkflowIcon} title="Browser control" value="CloakBrowser" />
            <NavRow Icon={GearIcon} title="Autocompact" value="Default model" last />
          </Group>

          <Group label="Workspaces" hint="Defaults, plugin settings, Git and MCP for each repository">
            <NavRow Icon={FolderIcon} title="sample-site" value="build · 2 set here" />
            <NavRow Icon={FolderIcon} title="agimon-site" value="Uses the computer values" last />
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

function SectionScreen({
  scheme,
  back = 'Settings',
  title,
  lede,
  footer,
  scrolled = 0,
  children,
}: {
  scheme?: DesignScheme;
  back?: string;
  title: string;
  lede?: string;
  footer?: ReactNode;
  /** How far down the page the story starts, to show what sits below the first screen. */
  scrolled?: number;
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
            <Text style={styles.backText} numberOfLines={1}>
              {back}
            </Text>
          </View>
          <Text style={styles.stackTitle} numberOfLines={1}>
            {title}
          </Text>
          <View style={styles.back} />
        </View>
        <ScrollView contentContainerStyle={[styles.sectionContent, { marginTop: -scrolled }]}>
          {lede ? <Text style={styles.lede}>{lede}</Text> : null}
          {children}
        </ScrollView>
        {footer}
      </View>
    </PhoneFrame>
  );
}

const FROM_GLOBAL = <OriginBadge kind="from-host" />;
const SET_HERE = <Badge tone="magenta">Set for this workspace</Badge>;
const UNSAVED = <Badge tone="magenta">Unsaved</Badge>;

const MODELS: SelectOption[] = [
  { value: 'claude-haiku-4-5', label: 'claude-haiku-4-5', group: 'Anthropic', detail: 'Fast, low cost' },
  { value: 'claude-sonnet-5', label: 'claude-sonnet-5', group: 'Anthropic' },
  { value: 'gpt-5-mini', label: 'gpt-5-mini', group: 'OpenAI' },
];

/** The generic package page: any plugin's settings section, rendered from its groups and fields. */
function Voice({ scheme, modelOpen = false }: { scheme?: DesignScheme; modelOpen?: boolean }) {
  return (
    <SectionScreen
      scheme={scheme}
      title="Voice"
      lede="Talk with Po in two ways. Pick what new sessions start with; switch from the Voice panel while voice runs."
      footer={modelOpen ? undefined : <SaveBar count={1} />}
    >
      <Group label="New sessions start with" hint="Press v e in a session to start voice.">
        <CardOption
          title="Live conversation"
          detail="Experimental. Back-and-forth talk that answers as you speak. Best for thinking out loud with Po."
        />
        <CardOption
          title="Daily work"
          detail="Say a request, Po transcribes it on this computer and narrates as it works. Best while Po is busy."
          selected
          last
        />
      </Group>

      <Group label="Live conversation" hint="Live handles the talking. Po still does the work in your session.">
        <Row
          title="ChatGPT"
          description="Signed in, shared with Image generation and Web search"
          leading={<Dot tone="green" />}
        />
        <SelectRow title="Voice" value="Default (cove)" placeholder />
        <FieldRow title="Model" placeholder="gpt-live-1-codex" mono last />
      </Group>

      <Group
        label="Daily work"
        hint="Listens with a transcriber on this computer. Dictation from the composer uses the same transcriber."
      >
        <SelectRow title="Transcriber" value="whisper-cpp" badge={UNSAVED} />
        <FieldRow title="Language" value="en" />
        <FieldRow title="Silence before sending (ms)" value="900" last />
      </Group>

      <Group label="Narration" hint="How daily work corrects what it heard and speaks back.">
        <SelectRow
          title="Correction and narration model"
          value="claude-haiku-4-5"
          options={MODELS}
          clearLabel="Use the default"
          open={modelOpen}
        />
        <SelectRow title="Narration engine" value="macOS say" last />
      </Group>
      <OnComputer>Narration plays on your computer, not on this phone.</OnComputer>
    </SectionScreen>
  );
}

/** The options sheet a select row opens: the kit Select, held open. */
function SelectSheet({ scheme }: { scheme?: DesignScheme }) {
  return <Voice scheme={scheme} modelOpen />;
}

function Workspace({ scheme }: { scheme?: DesignScheme }) {
  return (
    <SectionScreen scheme={scheme} title="sample-site">
      <Group label="Repository">
        <SelectRow title="Settings apply to" value="~/workspace/sample-site" last />
      </Group>

      <Group label="Defaults" hint="What the next session in this repository starts with.">
        <NavRow
          Icon={BranchIcon}
          title="Preset, domains and profile"
          value="build · design, source-control · default"
          last
        />
      </Group>

      <Group label="Plugin settings" hint="Leave a value alone to use the computer's.">
        <NavRow Icon={MessageIcon} title="Voice" value="Uses the computer values" />
        <NavRow Icon={LightbulbIcon} title="Planning" value="1 set here" trailing={<Dot tone="magenta" />} />
        <NavRow Icon={WorkflowIcon} title="Browser control" value="1 set here" trailing={<Dot tone="magenta" />} />
        <NavRow Icon={GearIcon} title="Autocompact" value="Uses the computer values" last />
      </Group>

      <Group label="Connections">
        <NavRow Icon={BranchIcon} title="Git remote" value="This machine's git" />
        <NavRow
          Icon={WrenchIcon}
          title="MCP servers"
          value={
            <View style={styles.inline}>
              <Dot tone="green" />
              <Text style={styles.rowValue}>3 servers · Up to date</Text>
            </View>
          }
          last
        />
      </Group>
    </SectionScreen>
  );
}

/** A package page at workspace scope: each value says whether it is inherited or set here. */
function WorkspacePlanning({ scheme }: { scheme?: DesignScheme }) {
  return (
    <SectionScreen
      scheme={scheme}
      back="sample-site"
      title="Planning"
      lede="The models plan mode switches to, and where written plans land."
    >
      <Group label="Planning">
        <SelectRow title="Main model" value="claude-opus-5-5" badge={SET_HERE} />
        <SelectRow title="Main thinking" value="high" badge={FROM_GLOBAL} />
        <SelectRow title="Subagent model" value="Default" placeholder badge={FROM_GLOBAL} />
        <SelectRow title="Subagent thinking" value="Default" placeholder badge={FROM_GLOBAL} />
        <FieldRow title="Plans directory" value=".po/plans" mono badge={FROM_GLOBAL} last />
      </Group>
      <Note>
        Saved to <Text style={styles.monoNote}>~/workspace/sample-site/.po/config.yaml</Text>
      </Note>
    </SectionScreen>
  );
}

function WorkspaceDefaults({ scheme }: { scheme?: DesignScheme }) {
  return (
    <SectionScreen
      scheme={scheme}
      back="sample-site"
      title="Defaults"
      lede="What the next session in this repository starts with. Leave one on inherit to follow the computer."
      footer={<SaveBar count={1} />}
    >
      <Group label="Preset">
        <CardOption title="Inherit" detail="From host: build" />
        <CardOption title="build" detail="Layers: core, source-control, task" selected />
        <CardOption title="review" detail="Layers: core, source-control" last />
      </Group>

      <Group label="Domains" hint="Pick any. None picked inherits the computer's set.">
        <View style={styles.chips}>
          <Badge tone="green">design</Badge>
          <Badge tone="green">source-control</Badge>
          <Badge>browser</Badge>
          <Badge>voice</Badge>
          <Badge>task</Badge>
        </View>
      </Group>

      <Group label="Profile">
        <SelectRow title="Profile" value="Inherit (none)" placeholder badge={UNSAVED} last />
      </Group>
      <Note>After saving, run po sync on your computer, and the next session starts with these.</Note>
    </SectionScreen>
  );
}

function Appearance({ scheme, corrected = false }: { scheme?: DesignScheme; corrected?: boolean }) {
  return (
    <SectionScreen scheme={scheme} title="Appearance" lede="Choose how Po looks and which layout it opens with.">
      <Group label="Theme" hint="Applied at once and remembered on this phone.">
        <CardOption title="Follow this phone" detail="Light by day, dark at night, as iOS decides." selected />
        {corrected ? (
          BUILTIN_THEMES.map((theme, index) => (
            <CardOption key={theme.name} title={theme.label} last={index === BUILTIN_THEMES.length - 1} />
          ))
        ) : (
          <>
            <CardOption title="Light" />
            <CardOption title="Dark" last />
          </>
        )}
      </Group>

      <Group
        label="Phone layout"
        hint="The arrangement this app opens with. Set it for everyone, or let one workspace choose."
      >
        <SelectRow title="Applies to" value="Computer default" />
        <CardOption
          title="Advanced"
          detail={
            <View style={styles.optionDetail}>
              <Text style={styles.rowValue}>Sessions, activity and context as pushed screens.</Text>
              <Text style={styles.mono}>po-template-advanced</Text>
            </View>
          }
          selected
          last
        />
      </Group>
      <View style={styles.actions}>
        <Button variant="outline" size="sm">
          Set as default
        </Button>
        <Button variant="ghost" size="sm">
          Use automatic fallback
        </Button>
      </View>
      <Note>
        Saved to <Text style={styles.monoNote}>~/.po/config.yaml</Text>. Currently using automatic fallback (default).
      </Note>
    </SectionScreen>
  );
}

function Images({ scheme }: { scheme?: DesignScheme }) {
  return (
    <SectionScreen
      scheme={scheme}
      title="Images"
      lede="How large an image can be when it reaches a model. This covers images the agent reads and the ones you attach. Pi's own settings screen changes the same values."
    >
      <Group label="Resizing">
        <SwitchRow
          title="Resize large images"
          description="When off, images go out at the size they arrived, and some providers then reject the whole conversation."
          value
        />
        <FieldRow
          title="Longest edge"
          value="2000"
          detail="In pixels, from 256 to 2048; anything outside is clamped. Tool results are always capped at 2048."
          trailing={
            <Button variant="outline" size="sm">
              Save
            </Button>
          }
          last
        />
      </Group>
    </SectionScreen>
  );
}

const PLUGINS: Array<{ id: string; contributes: string }> = [
  { id: 'po-voice', contributes: 'Settings · Activity · Composer action' },
  { id: 'po-plan', contributes: 'Settings · Mode' },
  { id: 'po-browse', contributes: 'Settings · Activity' },
  { id: 'po-git', contributes: 'Workspace panel · Context' },
  { id: 'po-mcp', contributes: 'Workspace panel' },
  { id: 'po-log', contributes: 'Settings' },
];

function Plugins({ scheme }: { scheme?: DesignScheme }) {
  return (
    <SectionScreen
      scheme={scheme}
      title="Plugins"
      lede="What each installed plugin adds to Po. Install and remove them with po sync on your computer."
    >
      <Group label="Installed" hint="14 plugins">
        {PLUGINS.map((plugin, index) => (
          <Row key={plugin.id} title={plugin.id} description={plugin.contributes} last={index === PLUGINS.length - 1} />
        ))}
      </Group>
      <Group label="Conflicts">
        <View style={styles.empty}>
          <CheckIcon size={18} color="green" />
          <Text style={styles.rowTitle}>Nothing to settle</Text>
          <Text style={styles.rowValue}>No two plugins asked for the same name.</Text>
        </View>
      </Group>
    </SectionScreen>
  );
}

const PERIODS = ['Past day', 'Past week', 'Past month', 'All history'];
const SERIES = [
  { value: 'total', label: 'Total' },
  { value: 'input', label: 'Input' },
  { value: 'output', label: 'Output' },
];
/** Thousands of tokens per day for the past week; the peak axis reads 1M. */
const TIMELINE = [
  ['Mon', 420],
  ['Tue', 610],
  ['Wed', 380],
  ['Thu', 720],
  ['Fri', 940],
  ['Sat', 300],
  ['Sun', 820],
] as const;
const AXIS_PEAK = 1000;
const PLOT_HEIGHT = 140;
const COUNTERS = [
  ['Cache reads', '2.8M'],
  ['Reasoning tokens', '96K'],
  ['Usage events', '1,812'],
  ['Log and span records', '24K'],
];
const MODEL_GROUPS = [
  { key: 'claude-opus-5-5', tokens: '2.6M', share: 61.9, issues: '2 issues' },
  { key: 'claude-haiku-4-5', tokens: '1.1M', share: 26.2, issues: '1 issue' },
  { key: 'gpt-5-mini', tokens: '380K', share: 9, issues: '0 issues' },
];

/** The web TimelineChart as Views: one blue column per bucket, the newest one picked out in cyan. */
function Timeline() {
  return (
    <Panel style={styles.chartPanel}>
      <View style={styles.chartHead}>
        <Text style={styles.chartTitle}>Usage over time</Text>
        <Text style={styles.rowValue}>Recorded tokens, not estimated spend.</Text>
      </View>
      <SegmentedControl
        accessibilityLabel="Timeline token counter"
        options={SERIES}
        value="total"
        onValueChange={() => undefined}
      />
      <View style={styles.plot}>
        <View style={styles.axis}>
          {['1M', '500K', '0'].map((tick) => (
            <Text key={tick} style={styles.axisText}>
              {tick}
            </Text>
          ))}
        </View>
        <View style={styles.columns} accessibilityLabel="tokens per day, peak 940K">
          {TIMELINE.map(([day, tokens], index) => (
            <View key={day} style={styles.column}>
              <View style={styles.columnTrack}>
                <View
                  style={[
                    styles.bar,
                    { height: (tokens / AXIS_PEAK) * PLOT_HEIGHT },
                    index === TIMELINE.length - 1 && styles.barActive,
                  ]}
                />
              </View>
              <Text style={styles.axisText}>{day}</Text>
            </View>
          ))}
        </View>
      </View>
      <Text style={styles.rowValue}>
        Sun · <Text style={styles.readout}>820K tokens</Text> · 7 recorded day buckets
      </Text>
    </Panel>
  );
}

/** The web GroupBars: each consumer's share of the reported total as a thin blue bar. */
function GroupBar({
  name,
  tokens,
  share,
  issues,
  last,
}: {
  name: string;
  tokens: string;
  share: number;
  issues: string;
  last?: boolean;
}) {
  return (
    <View style={[styles.field, !last && styles.divider]}>
      <View style={styles.inline}>
        <Text style={[styles.rowTitle, styles.flex]} numberOfLines={1}>
          {name}
        </Text>
        <Text style={styles.groupValue}>{tokens}</Text>
      </View>
      <View style={styles.barTrack}>
        <View style={[styles.barFill, { width: `${share}%` }]} />
      </View>
      <View style={styles.inline}>
        <Text style={[styles.rowValue, styles.flex]}>{share.toFixed(1)}% of total</Text>
        <Text style={styles.rowValue}>{issues}</Text>
      </View>
    </View>
  );
}

function Metrics({ scheme, scrolled }: { scheme?: DesignScheme; scrolled?: number }) {
  return (
    <SectionScreen
      scheme={scheme}
      scrolled={scrolled}
      title="Metrics"
      lede="Tokens and recurring failures from Po's own logs on your computer."
    >
      <View style={styles.periods} accessibilityLabel="Metrics period">
        {PERIODS.map((period) => (
          <View key={period} style={[styles.period, period === 'Past week' && styles.periodOn]}>
            <Text style={period === 'Past week' ? styles.periodOnText : styles.rowValue}>{period}</Text>
          </View>
        ))}
      </View>

      <View style={styles.tiles}>
        {[
          ['Total tokens', '4.2M', 'Provider-reported total'],
          ['Input tokens', '3.9M', 'Reported input counter'],
          ['Output tokens', '310K', 'Reported output counter'],
          ['Recorded issues', '3', 'Detected in this selection'],
        ].map(([label, value, hint]) => (
          <Panel key={label} style={styles.tile}>
            <Text style={styles.rowValue}>{label}</Text>
            <Text style={styles.tileValue}>{value}</Text>
            <Text style={styles.tileHint}>{hint}</Text>
          </Panel>
        ))}
      </View>

      <Timeline />

      <Group
        label="Reported counters"
        hint="Independent counters from providers. They may overlap and need not add up to the total."
      >
        {COUNTERS.map(([name, value], index) => (
          <Row key={name} title={name} last={index === COUNTERS.length - 1}>
            <Text style={styles.groupValue}>{value}</Text>
          </Row>
        ))}
      </Group>

      <Group label="Tokens by model" hint="Largest recorded consumers. Tap a named row to filter.">
        <SelectRow title="Group by" value="Model" />
        {MODEL_GROUPS.map((group, index) => (
          <GroupBar
            key={group.key}
            name={group.key}
            tokens={group.tokens}
            share={group.share}
            issues={group.issues}
            last={index === MODEL_GROUPS.length - 1}
          />
        ))}
      </Group>

      <Group label="Tool token samples" hint="Which tools participate in token-heavy turns?">
        <Row title="read" description={<Text style={styles.mono}>1,204 calls</Text>}>
          <Text style={styles.selectValue}>1.6M</Text>
        </Row>
        <Row title="bash" description={<Text style={styles.mono}>866 calls</Text>}>
          <Text style={styles.selectValue}>920K</Text>
        </Row>
        <Row title="edit" description={<Text style={styles.mono}>412 calls</Text>} last>
          <Text style={styles.selectValue}>540K</Text>
        </Row>
      </Group>

      <Group label="Issues" hint="Inspect recurring failures and the evidence behind them.">
        <NavRow title="bash exited non-zero" value="12 times · sample-site" trailing={<Dot tone="red" />} />
        <NavRow title="Provider rate limit" value="4 times · anthropic" trailing={<Dot tone="red" />} last />
      </Group>
    </SectionScreen>
  );
}

function GitRemote({ scheme }: { scheme?: DesignScheme }) {
  return (
    <SectionScreen
      scheme={scheme}
      back="sample-site"
      title="Git remote"
      lede="How git reaches your remote for this repository."
    >
      <Group label="Connection">
        <CardOption
          title="This machine's git"
          detail="Whatever git here already does: your credential helper, SSH config and agent."
        />
        <CardOption title="HTTPS token" detail="A username and personal access token for one host." selected />
        <CardOption title="SSH key" detail="A key file on this machine, or your ssh-agent." last />
      </Group>
      <Group label="HTTPS token">
        <FieldRow title="Host" value="github.com" mono detail="The one host this token is sent to." />
        <FieldRow title="Username" value="vuongngo" />
        <FieldRow title="Personal access token" placeholder="Leave blank to keep it" last />
      </Group>
      <Button variant="primary" size="md">
        Save
      </Button>
      <Note>The token is saved on your computer, never on this phone.</Note>
    </SectionScreen>
  );
}

function McpServers({ scheme }: { scheme?: DesignScheme }) {
  return (
    <SectionScreen scheme={scheme} back="sample-site" title="MCP servers">
      <Group
        label="Catalog"
        hint="Po reads the cached catalog on this machine. Discovery contacts each configured server."
      >
        <Row title="Up to date" description="Synced 2 hours ago" leading={<Dot tone="green" />} last>
          <Button variant="outline" size="sm">
            Discover
          </Button>
        </Row>
      </Group>

      <Group label="Servers">
        <Row title="github" description="Connected · 41 tools" leading={<Dot tone="green" />} />
        <Row title="linear" description="Needs sign-in" leading={<Dot tone="magenta" />}>
          <Button variant="outline" size="sm">
            Sign in
          </Button>
        </Row>
        <Row
          title="figma"
          description="Not connected. Run discovery to see what this server offers."
          leading={<Dot tone="muted" />}
          last
        />
      </Group>
      <Note>Left out by policy: puppeteer</Note>
    </SectionScreen>
  );
}

export const meta = {
  title: 'Native/Design/Settings Parity 2',
  component: Root,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <Root /> };
export const RootLight = { render: () => <Root scheme="light" /> };
export const RootScrolledDark = { render: () => <Root scrolled /> };
export const RootScrolledLight = { render: () => <Root scheme="light" scrolled /> };
export const VoiceDark = { render: () => <Voice /> };
export const VoiceLight = { render: () => <Voice scheme="light" /> };
export const SelectSheetDark = { render: () => <SelectSheet /> };
export const SelectSheetLight = { render: () => <SelectSheet scheme="light" /> };
export const WorkspaceDark = { render: () => <Workspace /> };
export const WorkspaceLight = { render: () => <Workspace scheme="light" /> };
export const WorkspacePlanningDark = { render: () => <WorkspacePlanning /> };
export const WorkspacePlanningLight = { render: () => <WorkspacePlanning scheme="light" /> };
export const WorkspaceDefaultsDark = { render: () => <WorkspaceDefaults /> };
export const WorkspaceDefaultsLight = { render: () => <WorkspaceDefaults scheme="light" /> };
export const AppearanceCorrectedChoices = { render: () => <Appearance corrected /> };
export const AppearanceDark = { render: () => <Appearance /> };
export const AppearanceLight = { render: () => <Appearance scheme="light" /> };
export const ImagesDark = { render: () => <Images /> };
export const ImagesLight = { render: () => <Images scheme="light" /> };
export const PluginsDark = { render: () => <Plugins /> };
export const PluginsLight = { render: () => <Plugins scheme="light" /> };
export const MetricsDark = { render: () => <Metrics /> };
export const MetricsLight = { render: () => <Metrics scheme="light" /> };
export const MetricsScrolledDark = { render: () => <Metrics scrolled={700} /> };
export const MetricsScrolledLight = { render: () => <Metrics scheme="light" scrolled={700} /> };
export const GitRemoteDark = { render: () => <GitRemote /> };
export const GitRemoteLight = { render: () => <GitRemote scheme="light" /> };
export const McpServersDark = { render: () => <McpServers /> };
export const McpServersLight = { render: () => <McpServers scheme="light" /> };

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const mono = fontOf(theme.fontFamily.mono);
  const text = (size: 'sm' | 'base' | 'lg' | '2xl' | '3xl', color: string) => ({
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
    scrolled: { marginTop: -620 },
    sectionContent: {
      gap: theme.spacing(5),
      paddingHorizontal: theme.spacing(4),
      paddingTop: theme.spacing(4),
      paddingBottom: theme.spacing(24),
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
    cardOption: { alignItems: 'flex-start' },
    field: {
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
    },
    divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
    rowText: { flex: 1, minWidth: 0, gap: 2, alignItems: 'flex-start' },
    rowTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    selectedTitle: { color: theme.colors.green },
    rowValue: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    selectValue: { ...text('sm', theme.colors.text), maxWidth: 170 },
    mono: { ...text('sm', theme.colors.dim), fontFamily: mono },
    monoInput: { fontFamily: mono },
    monoNote: { fontFamily: mono },
    tick: { width: 18, paddingTop: 2 },
    optionDetail: { gap: 2 },
    inline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2), padding: theme.spacing(4) },
    actions: { flexDirection: 'row', gap: theme.spacing(2), paddingHorizontal: theme.spacing(1) },
    connected: text('sm', theme.colors.green),
    note: {
      ...text('sm', theme.colors.dim),
      lineHeight: theme.lineHeightRelaxed.sm,
      paddingHorizontal: theme.spacing(1),
    },
    onComputer: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(1),
      marginTop: -theme.spacing(2),
    },
    onComputerText: { ...text('sm', theme.colors.dim), flex: 1 },
    empty: { alignItems: 'center', gap: theme.spacing(1), padding: theme.spacing(5) },
    periods: { flexDirection: 'row', gap: theme.spacing(1.5), flexWrap: 'wrap' },
    period: {
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(1.5),
      borderRadius: 999,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
    },
    periodOn: { borderColor: theme.colors.green, borderWidth: 1.5 },
    periodOnText: { ...text('sm', theme.colors.green), fontWeight: theme.fontWeight.semibold },
    tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(3) },
    tile: { width: '47%', flexGrow: 1, gap: 2, padding: theme.spacing(3) },
    tileValue: { ...text('2xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    tileHint: { ...text('sm', theme.colors.faint) },
    chartPanel: { gap: theme.spacing(4), padding: theme.spacing(4) },
    chartHead: { gap: 2 },
    chartTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    plot: { flexDirection: 'row', gap: theme.spacing(2) },
    axis: { justifyContent: 'space-between', alignItems: 'flex-end', height: PLOT_HEIGHT, width: 36 },
    axisText: { ...text('sm', theme.colors.dim), fontVariant: ['tabular-nums'] },
    columns: { flex: 1, flexDirection: 'row', justifyContent: 'space-between' },
    column: { flex: 1, alignItems: 'center', gap: theme.spacing(1) },
    columnTrack: {
      height: PLOT_HEIGHT,
      width: '100%',
      justifyContent: 'flex-end',
      alignItems: 'center',
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors.border,
    },
    bar: { width: '62%', backgroundColor: theme.colors.blue, borderTopLeftRadius: 4, borderTopRightRadius: 4 },
    barActive: { backgroundColor: theme.colors.cyan },
    readout: { color: theme.colors.blue, fontWeight: theme.fontWeight.semibold },
    groupValue: {
      ...text('base', theme.colors.hi),
      fontWeight: theme.fontWeight.semibold,
      fontVariant: ['tabular-nums'],
    },
    barTrack: { height: 6, borderRadius: 3, overflow: 'hidden', backgroundColor: theme.colors.border },
    barFill: { height: '100%', borderRadius: 3, backgroundColor: theme.colors.blue },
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
    back: { flexDirection: 'row', alignItems: 'center', width: 110 },
    backChevron: { transform: [{ rotate: '180deg' }] },
    backText: { ...text('lg', theme.colors.green), flexShrink: 1 },
    stackTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flexShrink: 1 },
    saveBar: {
      position: 'absolute',
      left: theme.spacing(3),
      right: theme.spacing(3),
      bottom: theme.spacing(8),
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingLeft: theme.spacing(4),
      paddingRight: theme.spacing(2),
      paddingVertical: theme.spacing(2),
      backgroundColor: theme.colors.panel,
      borderRadius: 14,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
    },
  };
});
