import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, WorkflowToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { WorkflowToolMessage } from './WorkflowToolMessage.native';

/** The tools answer in JSON text blocks, so the fixtures are the payloads themselves. */
const json = (payload: unknown) => ({
  content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  details: payload,
});
const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: null });

const CATALOG = {
  directory: '.po/workflows',
  page: 1,
  pageSize: 10,
  total: 3,
  totalPages: 1,
  tags: [
    { tag: 'release', count: 2 },
    { tag: 'ci', count: 1 },
  ],
  workflows: [
    { name: 'release', path: '.po/workflows/release.workflow.yaml', description: 'Cut a release', tags: ['release'] },
    { name: 'nightly', path: '.po/workflows/nightly.workflow.yaml', description: 'Nightly checks', tags: ['ci'] },
    { name: 'hotfix', path: '.po/workflows/hotfix.workflow.yaml', description: '', tags: ['release'] },
  ],
};

const STATUS = {
  runKey: 'release-2025-01-14',
  workspace: 'po',
  displayName: 'release',
  stage: 'running',
  runner: 'rmux',
  startedAt: '2025-01-14T09:12:00.000Z',
  position: { job: 'build', step: 'pnpm build' },
  jobs: [{ name: 'build', phase: 'job', status: 'running', steps: [{ name: 'pnpm build', status: 'running' }] }],
};

const FAILED_RUNS = [
  {
    runKey: 'release-2025-01-13',
    workspace: 'po',
    displayName: 'release',
    outcome: 'failed',
    failedJob: 'build',
    updatedAt: '2025-01-13T21:52:10.000Z',
  },
  {
    runKey: 'nightly-2025-01-12',
    workspace: 'po',
    displayName: 'nightly',
    outcome: 'interrupted',
    updatedAt: '2025-01-12T03:04:00.000Z',
  },
];

const LAUNCHED = [
  'Started release in workspace po.',
  'Run key: release-2025-01-14',
  'Next steps for the agent: poll workflow_run status.',
].join('\n');

const props = (overrides: Parameters<typeof toolMessagePropsFixture>[0]) => toolMessagePropsFixture(overrides).props;

/* Opens the card from a mount ref so the screenshot shows the body (react-native-web renders the header as a DOM button). */
const openCard = (node: unknown) =>
  (node as { querySelector?: (selector: string) => { click(): void } | null } | null)
    ?.querySelector?.('[role="button"]')
    ?.click();

function State({ caption, open = false, children }: { caption: string; open?: boolean; children: ReactNode }) {
  return (
    <View style={styles.state} {...(open ? { ref: openCard } : {})}>
      <Text style={styles.caption}>{caption}</Text>
      {children}
    </View>
  );
}

/* The theme is global to the runtime, so every export sets its own: the dark one too. */
function Cards({ scheme }: { scheme: 'dark' | 'light' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>
        <View style={styles.cards}>
          <State caption="collapsed · list_workflows, the catalog preview">
            <WorkflowToolMessage
              {...props({
                toolName: 'list_workflows',
                args: { directory: '.po/workflows', page: 1, pageSize: 10 },
                result: json(CATALOG),
              })}
            />
          </State>
          <State caption="running · launch_workflow">
            <WorkflowToolMessage
              {...props({
                toolName: 'launch_workflow',
                args: { workflowPath: '.po/workflows/release.workflow.yaml', workspace: 'po', runner: 'rmux' },
                result: text('Resolving workflow…\nValidating inputs…'),
                running: true,
              })}
            />
          </State>
          <State caption="expanded · launch_workflow accepted" open>
            <WorkflowToolMessage
              {...props({
                toolName: 'launch_workflow',
                args: { workflowPath: '.po/workflows/release.workflow.yaml', workspace: 'po', runner: 'rmux' },
                result: text(LAUNCHED),
              })}
            />
          </State>
          <State caption="expanded · workflow_run status" open>
            <WorkflowToolMessage
              {...props({
                toolName: 'workflow_run',
                args: { action: 'status', workspace: 'po', runKey: 'release-2025-01-14' },
                result: json(STATUS),
              })}
            />
          </State>
          <State caption="expanded · workflow_tools list-failed, laid out" open>
            <WorkflowToolMessage
              {...props({
                toolName: 'workflow_tools',
                args: { action: 'list-failed', workspace: 'po' },
                result: json(FAILED_RUNS),
              })}
            />
          </State>
          <State caption="empty · no failed runs" open>
            <WorkflowToolMessage
              {...props({ toolName: 'workflow_tools', args: { action: 'list-failed' }, result: json([]) })}
            />
          </State>
          <State caption="scaffold_workflow · created">
            <WorkflowToolMessage
              {...props({
                toolName: 'scaffold_workflow',
                args: { path: '.po/workflows/build.workflow.yml' },
                result: text('Created workflow skeleton: /repo/.po/workflows/build.workflow.yml'),
              })}
            />
          </State>
          <State caption="failed · workflow_run status">
            <WorkflowToolMessage
              {...props({
                toolName: 'workflow_run',
                args: { action: 'status', workspace: 'po', runKey: 'release-2025-01-09' },
                result: json({ error: 'No workflow run release-2025-01-09 in workspace po.' }),
                isError: true,
              })}
            />
          </State>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Workflow/WorkflowToolMessage',
  component: WorkflowToolMessage,
  tags: ['style-system', 'native'],
};
export default meta;
export const Playground = { render: () => <Cards scheme="dark" /> };
export const PlaygroundLight = { render: () => <Cards scheme="light" /> };

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { width: 402, backgroundColor: theme.colors.bg },
  cards: { gap: theme.spacing(6), padding: theme.spacing(4) },
  state: { gap: theme.spacing(2) },
  caption: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    textTransform: 'uppercase',
    color: theme.colors.dim,
  },
}));

export const DeleteDefinition = {
  tags: ['style-system', 'mockup'],
  render: () => {
    UnistylesRuntime.setAdaptiveThemes(false);
    UnistylesRuntime.setTheme('dark');
    return (
      <PoNativeProvider>
        <View style={styles.phone}>
          <View style={styles.cards} ref={openCard}>
            <WorkflowToolMessage
              {...props({
                toolName: 'workflow_delete_definition',
                args: { source: 'org', key: 'release.workflow.yml' },
                result: json({ source: 'org', key: 'release.workflow.yml', deleted: true }),
              })}
            />
          </View>
        </View>
      </PoNativeProvider>
    );
  },
};
