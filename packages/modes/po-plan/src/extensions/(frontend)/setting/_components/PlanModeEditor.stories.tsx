/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`, so it is not named at the point of definition.
 *
 * The add/edit dialog and the remove confirmation on Settings > Plan modes.
 * Dialogs are pinned open so each state renders the same every time.
 */
import type { PlanModeDraft, PlanModeEntry } from '../../../../types/planModes';
import { PlanModeEditor, RemovePlanModeDialog, type PlanModeEditorProps } from './PlanModeEditor';

const draft: PlanModeDraft = {
  id: 'code-review',
  label: 'Code Review',
  description: 'Review a change and plan the fixes.',
  brief:
    'Review the change, commit range or files the person names. Trace changed behavior through callers, contracts and relevant tests. Focus on concrete bugs, regressions, security risks and missing tests, not style.\n\nPresent findings in severity order with file and line references and a minimal proposed fix. Turn them into a scoped remediation plan.',
};
const empty: PlanModeDraft = { id: '', label: '', description: '', brief: '' };

const noop = () => undefined;
const handlers = { onOpenChange: noop, onDraftChange: noop, onSubmit: noop, onReload: noop };

function Page(props: Partial<PlanModeEditorProps>) {
  return (
    <div className="min-h-screen w-screen bg-po-bg">
      <PlanModeEditor open scope="host" draft={draft} {...handlers} {...props} />
    </div>
  );
}

const meta = {
  title: 'Plan/Settings/PlanModeEditor',
  component: PlanModeEditor,
  tags: ['style-system'],
};

export default meta;

/** A new host mode, filled in. */
export const Playground = { render: () => <Page /> };

/** Starting from nothing: Save waits until id, label and brief are filled. */
export const New = { render: () => <Page draft={empty} /> };

/** Editing a workspace mode: the id is fixed. */
export const Edit = { render: () => <Page scope="workspace" existing /> };

/** The fix sits beside the field and what was typed stays. */
export const ValidationError = {
  render: () => (
    <Page
      draft={{ ...draft, id: 'Normal' }}
      errors={{ id: 'normal is built in. Pick another id, such as normal-strict.' }}
    />
  ),
};

/** Someone changed the file meanwhile: nothing saved, draft kept, Reload offered. */
export const Conflict = { render: () => <Page existing conflict /> };

export const Saving = { render: () => <Page saving /> };

const override: PlanModeEntry = { ...draft, scope: 'workspace', overridesHost: true };
const hostMode: PlanModeEntry = { ...draft, scope: 'host', overridesHost: false };

/** Removing a workspace override says which mode comes back. */
export const RemoveOverride = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <RemovePlanModeDialog open mode={override} onOpenChange={noop} onConfirm={noop} />
    </div>
  ),
};

/** Removing a mode says sessions using it plan as normal. */
export const Remove = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <RemovePlanModeDialog open mode={hostMode} onOpenChange={noop} onConfirm={noop} />
    </div>
  ),
};
