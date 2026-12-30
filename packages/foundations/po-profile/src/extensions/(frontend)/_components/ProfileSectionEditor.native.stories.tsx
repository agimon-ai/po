import { t } from '@agimon-ai/po-core/native';
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { ScrollView, useWindowDimensions } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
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
import { ProfileSectionEditor } from './ProfileSectionEditor.native';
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

const meta = {
  title: 'Native/Profile/SectionEditor',
  component: ProfileSectionEditor,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

function Frame({ children, scheme = 'light' }: { children: ReactNode; scheme?: 'light' | 'dark' }) {
  const { height, width } = useWindowDimensions();
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <ScrollView style={{ height, width }} contentContainerStyle={styles.screen}>
        {children}
      </ScrollView>
    </PoNativeProvider>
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
  dark = false,
}: EditorStoryProps) {
  const [values, setValues] = useState<SectionValues>(draft ?? baseline);
  const [errors, setErrors] = useState<SectionErrors>(showErrors ? validateSection(section, draft ?? baseline, t) : {});
  const [current, setCurrent] = useState<SectionStatus>(status);
  return (
    <Frame scheme={dark ? 'dark' : 'light'}>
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

const styles = StyleSheet.create((theme) => ({
  screen: { flexGrow: 1, padding: theme.spacing(4), backgroundColor: theme.colors.bg },
}));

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

export const Playbook = {
  render: () => (
    <EditorStory
      section={playbookSection}
      baseline={{ playbook: 'Ask before deleting files.' }}
      draft={{ playbook: 'Ask before deleting files. Verify the result.' }}
    />
  ),
};
