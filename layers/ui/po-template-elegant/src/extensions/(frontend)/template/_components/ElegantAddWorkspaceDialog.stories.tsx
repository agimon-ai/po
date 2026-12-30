import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button, Input, TooltipProvider } from '@agimon-ai/po-web-components';
import type { WorkspaceAdmissionDraft } from '@agimon-ai/po-web-dashboard';
import { templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import { useState, type CSSProperties } from 'react';

import { ElegantAddWorkspaceDialogView } from './ElegantAddWorkspaceDialog';

const actions = templateRailStub().rail.actions;
function storyTheme(scheme: 'light' | 'dark'): CSSProperties {
  const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!;
  return { ...themeCssVariables(theme), colorScheme: scheme } as CSSProperties;
}
const meta = {
  title: 'Templates/Elegant/Add workspace dialog',
  component: ElegantAddWorkspaceDialogView,
  tags: ['style-system', 'mockup'],
};
export default meta;

type TargetState = 'declared' | 'added' | 'loading' | 'error' | 'partial' | 'manual' | 'blank';
const DECLARATIONS = [
  { name: 'Build', instructions: 'Implement the smallest working change. Run the affected tests.' },
  { name: 'Review', instructions: 'Review for concrete defects. Do not edit files.' },
  { name: 'Plan', instructions: 'Explore the repository and propose a plan before writing code.' },
];

function AdmissionTarget({ state = 'declared', scheme = 'light' }: { state?: TargetState; scheme?: 'light' | 'dark' }) {
  const declared = state === 'declared' || state === 'added' || state === 'partial';
  const added = state === 'partial' ? ['Build', 'Review'] : state === 'added' ? ['Build'] : [];
  const [draft, setDraft] = useState<WorkspaceAdmissionDraft>({
    name: 'po',
    nameEdited: false,
    path: state === 'blank' ? '' : '/Users/dev/workspace/po',
    pending: false,
    error: '',
    instructions: state === 'manual' ? 'Keep changes small. Ask before pushing.' : '',
    discovering: state === 'loading',
    discoveryPath: '/Users/dev/workspace/po',
    checked: DECLARATIONS.map((entry) => entry.name),
    results: state === 'partial' ? [{ name: 'Plan', error: 'Could not add this workspace. Try again.' }] : [],
    ...(declared
      ? {
          discovery: {
            root: '/Users/dev/workspace/po',
            declarations: DECLARATIONS.map((entry) => ({
              ...entry,
              ...(added.includes(entry.name) ? { workspaceId: entry.name } : {}),
            })),
          },
        }
      : state === 'error'
        ? {
            discovery: {
              error:
                'Could not read .po/config.yaml: workspaces[1].name must not be blank. Fix the file, then try again.',
            },
          }
        : {}),
  });
  return (
    <TooltipProvider>
      <div style={storyTheme(scheme)} className="h-screen w-screen bg-po-bg font-sans text-po-text">
        <ElegantAddWorkspaceDialogView
          style={storyTheme(scheme)}
          suggestedPaths={[]}
          actions={actions}
          draft={draft}
          updateDraft={(update) => setDraft((held) => ({ ...held, ...update }))}
          onRetry={() => {}}
        />
      </div>
    </TooltipProvider>
  );
}

export const Playground = { render: () => <AdmissionTarget /> };
export const Blank = { render: () => <AdmissionTarget state="blank" /> };
export const Declared = { render: () => <AdmissionTarget /> };
export const DeclaredDark = { render: () => <AdmissionTarget scheme="dark" /> };
export const Discovering = { render: () => <AdmissionTarget state="loading" /> };
export const DeclaredWithAdded = { render: () => <AdmissionTarget state="added" /> };
export const DiscoveryError = { render: () => <AdmissionTarget state="error" /> };
export const PartialFailure = { render: () => <AdmissionTarget state="partial" /> };
export const ManualWithInstructions = { render: () => <AdmissionTarget state="manual" /> };

function ComputerAdmission({ scheme, retarget = false }: { scheme: 'light' | 'dark'; retarget?: boolean }) {
  const [host, setHost] = useState(retarget ? 'Build Box' : '');
  const [added, setAdded] = useState(false);
  const [pending, setPending] = useState(false);
  return (
    <div style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg p-4 font-sans text-base text-po-text">
      <section className="mx-auto flex max-w-md flex-col gap-4 rounded-xl border border-po-border bg-po-panel p-5">
        <h2 className="text-xl font-semibold">Add workspace</h2>
        <label>
          Computer
          <select
            required
            className="mt-1 block min-h-11 w-full rounded-md border border-po-border bg-po-bg px-3"
            value={host}
            onChange={(e) => {
              setHost(e.target.value);
              setPending(false);
              setAdded(false);
            }}
          >
            <option value="">All computers · Choose one</option>
            <option>Mac Studio</option>
            <option>Build Box</option>
          </select>
        </label>
        {!host ? (
          <p>Choose a computer to browse its folders.</p>
        ) : added ? (
          <p role="status">Workspace added on {host}.</p>
        ) : (
          <form
            key={host}
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              setPending(true);
            }}
          >
            {host === 'Mac Studio' ? (
              <p role="status">Could not read the workspace settings. Enter the details manually.</p>
            ) : (
              <p role="status">
                Choose a folder on Build Box. Details from the previous computer are not carried over.
              </p>
            )}
            <label>
              Folder
              <Input
                className="mt-1 block min-h-11 w-full"
                required
                defaultValue={host === 'Mac Studio' ? '/Users/dev/workspace/po' : ''}
              />
            </label>
            <label>
              Workspace name
              <Input className="mt-1 block min-h-11 w-full" required defaultValue={host === 'Mac Studio' ? 'Po' : ''} />
            </label>
            <label>
              Instructions (optional)
              <Input className="mt-1 block min-h-11 w-full" />
            </label>
            <Button className="min-h-11" disabled={pending} type="submit">
              {pending ? 'Adding workspace…' : 'Add workspace'}
            </Button>
            {pending ? (
              <Button className="min-h-11" type="button" variant="outline" onClick={() => setAdded(true)}>
                Show successful result
              </Button>
            ) : null}
          </form>
        )}
      </section>
    </div>
  );
}
export const AllComputersPickHost = { render: () => <ComputerAdmission scheme="light" /> };
export const AllComputersPickHostDark = { render: () => <ComputerAdmission scheme="dark" /> };
export const RetargetReset = { render: () => <ComputerAdmission retarget scheme="light" /> };
export const RetargetResetDark = { render: () => <ComputerAdmission retarget scheme="dark" /> };
