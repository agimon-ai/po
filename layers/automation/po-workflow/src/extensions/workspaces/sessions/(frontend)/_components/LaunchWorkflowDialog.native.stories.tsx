import {
  Button,
  Input,
  Label,
  ListRow,
  PoNativeProvider,
  SegmentedControl,
  Select,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  StatusBadge,
  Switch,
  Textarea,
  fontOf,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { LaunchWorkflowDialog } from './LaunchWorkflowDialog.native';

// Story-only target. No store, session transport, or engine is connected.
function RunnerAndPromptTarget({
  scheme = 'light',
  fallback = false,
  requested = false,
}: {
  scheme?: 'light' | 'dark';
  fallback?: boolean;
  requested?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [open, setOpen] = useState(true);
  const [submitted, setSubmitted] = useState(requested);
  const [runner, setRunner] = useState('rmux');
  const [prompt, setPrompt] = useState('Release 0.4.0 from main.');
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <Text style={styles.note}>Story target only. Nothing is launched.</Text>
        <Button
          variant="outline"
          onPress={() => {
            setOpen(true);
            setSubmitted(false);
          }}
        >
          Open launcher
        </Button>
        {fallback ? (
          open ? (
            <LaunchWorkflowDialog
              workflow={{
                name: 'release',
                description: 'Build, verify, publish, and tag a release.',
                relativePath: 'release.workflow.yaml',
                path: '/workspace/release.workflow.yaml',
                triggers: ['user_prompt'],
                inputs: [],
                jobs: [],
                tags: [],
                artifacts: [],
                runners: [],
                commands: [],
                warnings: [{ code: 'WORKFLOW_CHOICE_FALLBACK', resolution: 'inherited' }],
              }}
              initialPrompt={prompt}
              onClose={() => setOpen(false)}
              onLaunch={() => setSubmitted(true)}
            />
          ) : null
        ) : (
          <Sheet open={open} onOpenChange={setOpen}>
            <SheetContent keep>
              <SheetHeader closeLabel="Close launcher">
                <SheetTitle>{submitted ? 'Launch requested' : 'Start release'}</SheetTitle>
              </SheetHeader>
              <SheetBody>
                {submitted ? (
                  <View accessibilityLiveRegion="polite" style={styles.fields}>
                    <SheetDescription>Your request is ready for the workflow session.</SheetDescription>
                    <Text style={styles.note}>Story preview only. No workflow has started.</Text>
                  </View>
                ) : (
                  <View style={styles.fields}>
                    <SheetDescription>Build, verify, publish, and tag a release.</SheetDescription>
                    <Label>Runner</Label>
                    <View accessibilityRole="radiogroup" accessibilityLabel="Runner" style={styles.runners}>
                      {['rmux', 'tmux'].map((option) => (
                        <Button
                          key={option}
                          variant={runner === option ? 'secondary' : 'outline'}
                          accessibilityRole="radio"
                          accessibilityLabel={option}
                          aria-checked={runner === option}
                          onPress={() => setRunner(option)}
                        >
                          {option}
                        </Button>
                      ))}
                    </View>
                    <Label>Prompt</Label>
                    <Textarea
                      accessibilityLabel="Prompt"
                      value={prompt}
                      onChangeText={setPrompt}
                      rows={4}
                      placeholder="What would you like this workflow to do?"
                    />
                  </View>
                )}
              </SheetBody>
              <SheetFooter>
                {submitted ? (
                  <Button variant="outline" onPress={() => setOpen(false)}>
                    Close
                  </Button>
                ) : (
                  <>
                    <Button variant="outline" onPress={() => setOpen(false)}>
                      Cancel
                    </Button>
                    <Button variant="primary" disabled={!prompt.trim()} onPress={() => setSubmitted(true)}>
                      Start workflow
                    </Button>
                  </>
                )}
              </SheetFooter>
            </SheetContent>
          </Sheet>
        )}
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Workflow/LaunchWorkflowDialog (native)',
  component: RunnerAndPromptTarget,
  tags: ['style-system', 'native'],
};
export default meta;
const CATALOG_FIXTURES = [
  {
    id: 'release',
    name: 'release',
    summary: 'Build, verify, publish, and tag a release.',
    jobs: 4,
    status: 'ready' as const,
  },
  {
    id: 'dev-fix',
    name: 'dev-fix',
    summary: 'Reproduce, diagnose, patch, and verify a defect.',
    jobs: 3,
    status: 'ready' as const,
  },
  {
    id: 'nightly-audit',
    name: 'nightly-audit',
    summary: 'Run security and dependency checks across packages.',
    jobs: 2,
    status: 'ready' as const,
  },
];

function NativeLauncherTarget({
  scheme = 'light',
  initialStep = 'configure',
}: {
  scheme?: 'light' | 'dark';
  initialStep?: 'browse' | 'configure';
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [step, setStep] = useState<'browse' | 'configure'>(initialStep);
  const [query, setQuery] = useState('');
  const [channel, setChannel] = useState('stable');
  const [target, setTarget] = useState('all-packages');
  const [dryRun, setDryRun] = useState(true);
  const [prompt, setPrompt] = useState('');
  const filtered = CATALOG_FIXTURES.filter(
    (item) =>
      !query.trim() ||
      item.name.toLowerCase().includes(query.toLowerCase()) ||
      item.summary.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.headerRow}>
          <Text accessibilityRole="header" style={styles.title}>
            {step === 'browse' ? 'Workflows' : 'Configure release'}
          </Text>
          {step === 'configure' ? (
            <Button variant="ghost" onPress={() => setStep('browse')}>
              All workflows
            </Button>
          ) : null}
        </View>
        {step === 'browse' ? (
          <ScrollView contentContainerStyle={styles.fields}>
            <Input
              accessibilityLabel="Search workflows"
              placeholder="Search workflows..."
              value={query}
              onChangeText={setQuery}
            />
            {filtered.map((item) => (
              <ListRow
                key={item.id}
                title={item.name}
                description={item.summary}
                trailing={<StatusBadge tone="neutral">{`${item.jobs} jobs`}</StatusBadge>}
                onPress={() => setStep('configure')}
              />
            ))}
          </ScrollView>
        ) : (
          <ScrollView contentContainerStyle={styles.fields}>
            <Text style={styles.note}>Build, verify, publish, and tag a release.</Text>
            <View style={styles.fieldGroup}>
              <Label>Channel</Label>
              <SegmentedControl
                accessibilityLabel="Channel"
                value={channel}
                onValueChange={setChannel}
                options={[
                  { value: 'stable', label: 'Stable' },
                  { value: 'next', label: 'Next' },
                  { value: 'canary', label: 'Canary' },
                ]}
              />
            </View>
            <View style={styles.fieldGroup}>
              <Label>Package scope</Label>
              <Select
                title="Package scope"
                value={target}
                onValueChange={setTarget}
                options={[
                  { value: 'all-packages', label: 'All workspace packages' },
                  { value: 'po-core', label: '@agimon-ai/po-core' },
                  { value: 'po-workflow', label: '@agimon-ai/po-workflow' },
                  { value: 'po-web', label: '@agimon-ai/po-web-components' },
                ]}
              />
            </View>
            <View style={styles.switchRow}>
              <View style={styles.switchText}>
                <Label>Dry run</Label>
                <Text style={styles.note}>Validate and build without publishing tags.</Text>
              </View>
              <Switch value={dryRun} onValueChange={setDryRun} accessibilityLabel="Dry run" />
            </View>
            <View style={styles.fieldGroup}>
              <Label>Prompt (optional)</Label>
              <Textarea
                accessibilityLabel="Prompt (optional)"
                value={prompt}
                onChangeText={setPrompt}
                rows={3}
                placeholder="Optional extra instructions for this run..."
              />
            </View>
            <View style={styles.previewBox}>
              <Text style={styles.previewLabel}>Command preview</Text>
              <Text style={styles.previewCode}>
                {`/workflow .po/workflows/release.workflow.yaml --input channel=${channel} --input scope=${target}${dryRun ? ' --input dryRun=true' : ''}`}
              </Text>
            </View>
            <View style={styles.footerRow}>
              <Button variant="outline" onPress={() => setStep('browse')}>
                Back
              </Button>
              <Button variant="primary" onPress={() => undefined}>
                Start workflow
              </Button>
            </View>
          </ScrollView>
        )}
      </View>
    </PoNativeProvider>
  );
}

export const Playground = { render: () => <RunnerAndPromptTarget /> };
export const RunnerAndPrompt = { render: () => <RunnerAndPromptTarget /> };
export const RunnerAndPromptDark = { render: () => <RunnerAndPromptTarget scheme="dark" /> };
export const RunnerAndPromptRequested = { render: () => <RunnerAndPromptTarget requested /> };
export const CatalogBrowse = { render: () => <NativeLauncherTarget initialStep="browse" scheme="light" /> };
export const BrowseAndConfigure = { render: () => <NativeLauncherTarget initialStep="configure" scheme="light" /> };
export const BrowseAndConfigureDark = { render: () => <NativeLauncherTarget initialStep="configure" scheme="dark" /> };

const styles = StyleSheet.create((theme) => ({
  phone: {
    height: 852,
    width: '100%',
    backgroundColor: theme.colors.bg,
    padding: theme.spacing(5),
    gap: theme.spacing(3),
  },
  fields: { gap: theme.spacing(3) },
  runners: { flexDirection: 'row', gap: theme.spacing(2) },
  note: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
  },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  fieldGroup: { gap: theme.spacing(1.5) },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
  },
  switchText: { flex: 1, gap: theme.spacing(0.5) },
  previewBox: {
    gap: theme.spacing(1),
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  previewLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    color: theme.colors.dim,
    textTransform: 'uppercase',
  },
  previewCode: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.hi,
  },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: theme.spacing(2),
    paddingTop: theme.spacing(2),
  },
}));
export const LocalDefaults = {
  tags: ['style-system', 'mockup', 'native'],
  render: () => <RunnerAndPromptTarget fallback />,
};
