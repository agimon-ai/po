/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape, so no Storybook types are needed.
 */
import { useState } from 'react';

import type { SavedSecret, SecretPickerViewProps } from '../../../../../../types/vaultSecrets';
import { EMPTY_SECRET_DRAFT, secretNameOf } from '../_lib/secretModel';
import { SecretDialog } from './SecretDialog';
import { fixtureDraft, fixtureSecrets } from './secretPicker.fixture';

interface TargetProps {
  secrets?: readonly SavedSecret[] | 'loading';
  error?: string;
  account?: boolean;
  mode?: SecretPickerViewProps['mode'];
  filled?: boolean;
  shareNew?: boolean;
  draftError?: SecretPickerViewProps['draftError'];
}

function Target({
  secrets = fixtureSecrets,
  error,
  account = false,
  mode: initialMode = 'pick',
  filled = false,
  shareNew: initialShare = false,
  draftError,
}: TargetProps) {
  const [mode, setMode] = useState(initialMode);
  const [draft, setDraft] = useState(filled ? fixtureDraft : EMPTY_SECRET_DRAFT);
  const [shareNew, setShareNew] = useState(initialShare);
  const [attached, setAttached] = useState<string>();
  return (
    <div className="h-[720px] w-[1024px] bg-po-bg p-6 text-sm text-po-dim">
      <p>Interactive mockup. Nothing is saved. {attached ? `Attached ${attached}.` : null}</p>
      <SecretDialog
        open
        onOpenChange={() => undefined}
        {...(secrets === 'loading' ? {} : { secrets })}
        {...(error ? { error } : {})}
        account={account}
        mode={mode}
        draft={draft}
        {...(draftError ? { draftError } : {})}
        shareNew={shareNew}
        busy={false}
        onPick={setAttached}
        onAdd={() => setMode('add')}
        onBack={() => setMode('pick')}
        onDraftChange={(field, value) =>
          setDraft((current) => ({ ...current, [field]: field === 'name' ? secretNameOf(value) : value }))
        }
        onShareNewChange={setShareNew}
        onSubmit={() => setMode('pick')}
        onRetry={() => undefined}
      />
    </div>
  );
}

const meta = { title: 'Vault/Composer secret', component: Target, tags: ['style-system', 'mockup'] };
export default meta;
export const Pick = { render: () => <Target /> };
export const Loading = { render: () => <Target secrets="loading" /> };
export const Empty = { render: () => <Target secrets={[]} /> };
export const Unavailable = { render: () => <Target error="The request did not reach Po on your computer." /> };
export const Add = { render: () => <Target mode="add" filled /> };
export const AddShared = { render: () => <Target mode="add" filled account shareNew /> };
export const AddInvalidSite = {
  render: () => (
    <Target
      mode="add"
      filled
      draftError={{ field: 'sites', message: '“*.github.com” is not a web address, such as github.com.' }}
    />
  ),
};
