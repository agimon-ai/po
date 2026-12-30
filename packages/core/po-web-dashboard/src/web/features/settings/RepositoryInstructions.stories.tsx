import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import type { CSSProperties } from 'react';

import { RepositoryInstructionsView } from './RepositoryInstructions.tsx';

// Deterministic props for the production presentation.
const INSTRUCTIONS = 'Keep replies short.\nAsk before pushing changes.\nRun the focused tests before the full suite.';

interface InstructionsTargetProps {
  value?: string;
  saving?: boolean;
  error?: boolean;
  scheme?: 'light' | 'dark';
}

function InstructionsTarget({ value = '', saving = false, error = false, scheme = 'light' }: InstructionsTargetProps) {
  const theme = builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light');
  const style = (theme ? { ...themeCssVariables(theme), colorScheme: scheme } : {}) as CSSProperties;
  return (
    <div style={style} className="min-h-screen w-screen min-w-0 bg-po-bg p-3 font-sans text-po-text sm:p-8">
      <div className="mx-auto w-full max-w-5xl">
        <RepositoryInstructionsView
          value={value}
          saving={saving}
          error={error ? 'Instructions could not be saved. Your changes are still here. Try saving again.' : ''}
          onChange={() => undefined}
          onSave={() => undefined}
        />
      </div>
    </div>
  );
}

const meta = {
  title: 'Web/Settings/Repository instructions',
  component: InstructionsTarget,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = { render: () => <InstructionsTarget value={INSTRUCTIONS} /> };
export const Empty = { render: () => <InstructionsTarget /> };
export const Filled = { render: () => <InstructionsTarget value={INSTRUCTIONS} /> };
export const Saving = { render: () => <InstructionsTarget value={INSTRUCTIONS} saving /> };
export const Error = { render: () => <InstructionsTarget value={INSTRUCTIONS} error /> };
export const EmptyDark = { render: () => <InstructionsTarget scheme="dark" /> };
export const FilledDark = { render: () => <InstructionsTarget value={INSTRUCTIONS} scheme="dark" /> };
export const SavingDark = { render: () => <InstructionsTarget value={INSTRUCTIONS} saving scheme="dark" /> };
export const ErrorDark = { render: () => <InstructionsTarget value={INSTRUCTIONS} error scheme="dark" /> };
