import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 * The states and fixtures mirror the web story, WorkflowChildToolMessage.stories.tsx.
 */
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import {
  ARTIFACTS,
  CHILDREN,
  childJson,
  FAILED_CHILD,
  REPORT_ARGS,
  RUNNING_CHILD,
  SPAWN_ARGS,
} from './workflowChildTool.fixtures';
import { WorkflowChildToolMessage } from './WorkflowChildToolMessage.native';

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
          <State caption="collapsed · spawn child, the key figure">
            <WorkflowChildToolMessage
              {...props({ toolName: 'workflow_spawn_child', args: SPAWN_ARGS, result: childJson(RUNNING_CHILD) })}
            />
          </State>
          <State caption="running · spawn child">
            <WorkflowChildToolMessage
              {...props({ toolName: 'workflow_spawn_child', args: SPAWN_ARGS, running: true })}
            />
          </State>
          <State caption="expanded · child status, a failed child" open>
            <WorkflowChildToolMessage
              {...props({
                toolName: 'workflow_child_status',
                args: { invocationId: FAILED_CHILD.invocationId },
                result: childJson(FAILED_CHILD),
              })}
            />
          </State>
          <State caption="expanded · children, criteria and invocations" open>
            <WorkflowChildToolMessage
              {...props({ toolName: 'workflow_children', args: {}, result: childJson(CHILDREN) })}
            />
          </State>
          <State caption="expanded · report criteria" open>
            <WorkflowChildToolMessage
              {...props({ toolName: 'workflow_report_criteria', args: REPORT_ARGS, result: childJson(null) })}
            />
          </State>
          <State caption="expanded · review artifacts" open>
            <WorkflowChildToolMessage
              {...props({ toolName: 'workflow_review_artifacts', args: {}, result: childJson(ARTIFACTS) })}
            />
          </State>
          <State caption="empty · no children yet" open>
            <WorkflowChildToolMessage
              {...props({
                toolName: 'workflow_children',
                args: {},
                result: childJson({ ...CHILDREN, criteria: [], invocations: [] }),
              })}
            />
          </State>
          <State caption="failed · spawn refused">
            <WorkflowChildToolMessage
              {...props({
                toolName: 'workflow_spawn_child',
                args: { job: 'deploy', prompt: 'Deploy it.' },
                result: childJson({ error: 'Job deploy is not a child job of this workflow.' }),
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
  title: 'Native/Workflow/WorkflowChildToolMessage',
  component: WorkflowChildToolMessage,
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
