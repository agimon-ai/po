/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * Settings > Plan modes on this computer, and the same list in a workspace's
 * settings. Fixtures are fixed so every render is the same.
 */
import type { PlanModeEntry } from '../../../../types/planModes';
import { PlanModesView, type PlanModesViewProps } from './PlanModesView';

const codeReview: PlanModeEntry = {
  id: 'code-review',
  label: 'Code Review',
  description: 'Review a change and plan the fixes.',
  brief: 'Review the change the person names...',
  scope: 'host',
  overridesHost: false,
};
const architecture: PlanModeEntry = {
  id: 'architecture',
  label: 'Architecture',
  description: 'Compare two designs before choosing one.',
  brief: 'Compare at least two designs...',
  scope: 'host',
  overridesHost: false,
};
const workspaceReview: PlanModeEntry = {
  ...codeReview,
  description: 'Review against this repository’s lint rules.',
  scope: 'workspace',
  overridesHost: true,
};
const migration: PlanModeEntry = {
  id: 'migration',
  label: 'Migration',
  brief: 'Plan the data migration...',
  scope: 'workspace',
  overridesHost: false,
};

const noop = () => undefined;

function Page(props: PlanModesViewProps) {
  return (
    <div className="flex max-w-3xl flex-col bg-po-bg p-6">
      <PlanModesView onAdd={noop} onEdit={noop} onRemove={noop} onRetry={noop} {...props} />
    </div>
  );
}

const meta = {
  title: 'Plan/Settings/PlanModesView',
  component: PlanModesView,
  tags: ['style-system', 'mockup'],
};

export default meta;

/** Host Settings with two custom modes. */
export const Playground = { render: () => <Page scope="host" modes={[codeReview, architecture]} /> };

/** Nothing custom yet: the built-ins, and one calm way to add a mode. */
export const Empty = { render: () => <Page scope="host" modes={[]} /> };

/** Workspace settings: its own mode, its override of a host mode, and a host mode it only shows. */
export const WorkspaceOverride = {
  render: () => <Page scope="workspace" modes={[workspaceReview, architecture, migration]} />,
};

export const Loading = { render: () => <Page scope="host" /> };

/** The first read failed: say so, keep Normal, offer a retry. */
export const LoadFailed = { render: () => <Page scope="host" loadFailed /> };

/** A later reread failed: keep the last list and say it is stale. */
export const Stale = { render: () => <Page scope="host" modes={[codeReview]} stale /> };

/** Past the cap, hand-edited ids are named rather than silently dropped. */
export const OverCap = {
  render: () => <Page scope="host" modes={[codeReview, architecture]} hidden={['extra-1', 'extra-2']} />,
};
