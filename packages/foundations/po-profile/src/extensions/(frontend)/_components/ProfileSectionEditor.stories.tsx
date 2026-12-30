import { t } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { type CSSProperties, type ReactNode, useState } from 'react';

import {
  conflictMessage,
  failureMessage,
  identityDraft,
  identityInvalid,
  longDisplayName,
  longPersona,
  rheaDefault,
  rheaDefaultSection,
  rheaFixedRows,
  rheaIdentity,
  rheaPersona,
  rheaSettings,
  settingsDraft,
  settingsInvalid,
  settingsPromptOnly,
} from './profileSection.fixtures';
import { ProfileSectionEditor } from './ProfileSectionEditor';
import {
  identitySection,
  personaSection,
  playbookSection,
  settingsSection,
  validateSection,
  type ProfileSectionDefinition,
  type SectionErrors,
  type SectionStatus,
  type SectionValues,
} from './profileSectionTypes';

const meta = { title: 'Web/Profile/SectionEditor', component: ProfileSectionEditor, tags: ['style-system', 'mockup'] };
export default meta;

function Frame({ children, dark = false, narrow = false }: { children: ReactNode; dark?: boolean; narrow?: boolean }) {
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      style={
        theme ? ({ ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } as CSSProperties) : undefined
      }
      className="min-h-screen w-screen bg-po-bg px-4 py-6"
    >
      <div className="mx-auto max-w-xl data-narrow:max-w-sm" data-narrow={narrow ? '' : undefined}>
        {children}
      </div>
    </div>
  );
}

interface EditorStoryProps {
  section: ProfileSectionDefinition;
  baseline: SectionValues;
  draft?: SectionValues;
  status?: SectionStatus;
  message?: string;
  /** Show the checks the draft fails, as a Save press would. */
  showErrors?: boolean;
  /** Save only asks: a real caller answers, so this story never marks a save as done. */
  interactive?: boolean;
  fixed?: boolean;
  withReload?: boolean;
  dark?: boolean;
  narrow?: boolean;
}

function EditorStory({
  section,
  baseline,
  draft,
  status = 'idle',
  message,
  showErrors = false,
  interactive = false,
  fixed = false,
  withReload = false,
  dark,
  narrow,
}: EditorStoryProps) {
  const [values, setValues] = useState<SectionValues>(draft ?? baseline);
  const [errors, setErrors] = useState<SectionErrors>(showErrors ? validateSection(section, draft ?? baseline, t) : {});
  const [current, setCurrent] = useState<SectionStatus>(status);
  return (
    <Frame dark={dark} narrow={narrow}>
      <ProfileSectionEditor
        section={section}
        values={values}
        baseline={baseline}
        errors={errors}
        status={current}
        message={message}
        fixedRows={fixed ? rheaFixedRows : undefined}
        onChange={(key, value) => {
          setValues((existing) => ({ ...existing, [key]: value }));
          setErrors(({ [key]: _cleared, ...rest }) => rest);
        }}
        onSave={() => {
          if (interactive) setCurrent('saving');
        }}
        onInvalid={setErrors}
        onCancel={() => {
          setValues(baseline);
          setErrors({});
          setCurrent('idle');
        }}
        onReload={withReload ? () => undefined : undefined}
      />
    </Frame>
  );
}

export const Playground = {
  render: () => (
    <EditorStory section={identitySection} baseline={rheaIdentity} draft={identityDraft} fixed interactive />
  ),
};
export const Identity = {
  render: () => <EditorStory section={identitySection} baseline={rheaIdentity} draft={identityDraft} fixed />,
};
export const Persona = {
  render: () => (
    <EditorStory
      section={personaSection}
      baseline={rheaPersona}
      draft={{ persona: `${rheaPersona.persona} Ask before deleting files.` }}
    />
  ),
};
export const Settings = {
  render: () => <EditorStory section={settingsSection} baseline={rheaSettings} draft={settingsDraft} />,
};
export const DefaultProfile = {
  render: () => (
    <EditorStory section={rheaDefaultSection} baseline={rheaDefault} draft={{ defaultProfile: 'ponytail' }} />
  ),
};
export const NoChanges = { render: () => <EditorStory section={settingsSection} baseline={rheaSettings} /> };
export const Validation = {
  render: () => (
    <EditorStory section={identitySection} baseline={rheaIdentity} draft={identityInvalid} showErrors fixed />
  ),
};
export const SettingsValidation = {
  render: () => <EditorStory section={settingsSection} baseline={rheaSettings} draft={settingsInvalid} showErrors />,
};
export const PromptNeedsPeriod = {
  render: () => <EditorStory section={settingsSection} baseline={rheaSettings} draft={settingsPromptOnly} showErrors />,
};
export const Saving = {
  render: () => <EditorStory section={settingsSection} baseline={rheaSettings} draft={settingsDraft} status="saving" />,
};
export const Saved = {
  render: () => <EditorStory section={settingsSection} baseline={settingsDraft} status="saved" />,
};
export const Conflict = {
  render: () => (
    <EditorStory
      section={settingsSection}
      baseline={rheaSettings}
      draft={settingsDraft}
      status="conflict"
      message={conflictMessage}
      withReload
    />
  ),
};
export const Failed = {
  render: () => (
    <EditorStory
      section={settingsSection}
      baseline={rheaSettings}
      draft={settingsDraft}
      status="failed"
      message={failureMessage}
    />
  ),
};
export const LongPersona = {
  render: () => <EditorStory section={personaSection} baseline={rheaPersona} draft={longPersona} />,
};
export const LongName = {
  render: () => <EditorStory section={identitySection} baseline={rheaIdentity} draft={longDisplayName} fixed />,
};
export const Dark = {
  render: () => (
    <EditorStory
      section={settingsSection}
      baseline={rheaSettings}
      draft={settingsDraft}
      status="conflict"
      message={conflictMessage}
      withReload
      dark
    />
  ),
};
export const Narrow = {
  render: () => (
    <EditorStory section={settingsSection} baseline={rheaSettings} draft={settingsInvalid} showErrors narrow />
  ),
};

export const Playbook = {
  render: () => (
    <EditorStory
      section={playbookSection}
      baseline={{ playbook: 'Ask before deleting files.' }}
      draft={{ playbook: 'Ask before deleting files. Verify the result.' }}
    />
  ),
};
