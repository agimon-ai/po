import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  InfoStrip,
  Label,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Textarea,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { WorkflowCatalogEntryView } from '../../../../../types/webWorkflows';
import { launchWarningText, workflowLaunchLine } from '../_lib/launchLine';

/** Prompt-only workflows with local step defaults need no override controls. */
export function LaunchWorkflowDialog({
  workflow,
  initialPrompt,
  onClose,
  onLaunch,
}: {
  workflow: WorkflowCatalogEntryView;
  initialPrompt: string;
  onClose: () => void;
  onLaunch: (line: string) => void;
}) {
  const t = useT();
  const [prompt, setPrompt] = useState(initialPrompt);
  const [error, setError] = useState<string>();
  const disabled = !prompt.trim() || workflow.error !== undefined;
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent keep>
        <SheetHeader closeLabel={t('workflow.ui.cancel', 'Cancel')}>
          <SheetTitle>{t('workflow.ui.startNamedWorkflow', 'Start {name}', { name: workflow.name })}</SheetTitle>
        </SheetHeader>
        <SheetBody>
          <View style={styles.fields}>
            {workflow.description ? <SheetDescription>{workflow.description}</SheetDescription> : null}
            {workflow.warnings?.map(({ code, resolution }) => (
              <InfoStrip key={code} message={launchWarningText(t, resolution)} />
            ))}
            <Label>{t('workflow.ui.prompt', 'Prompt')}</Label>
            <Textarea
              accessibilityLabel={t('workflow.ui.prompt', 'Prompt')}
              value={prompt}
              onChangeText={setPrompt}
              rows={4}
              placeholder={t(
                'workflow.ui.whatWouldYouLikeThisWorkflowToDo',
                'What would you like this workflow to do?',
              )}
            />
            {workflow.error || error ? (
              <Text accessibilityRole="alert" style={styles.error}>
                {workflow.error ?? error}
              </Text>
            ) : null}
          </View>
        </SheetBody>
        <SheetFooter>
          <Button variant="outline" onPress={onClose}>
            {t('workflow.ui.cancel', 'Cancel')}
          </Button>
          <Button
            variant="primary"
            testID="launch-workflow-submit"
            disabled={disabled}
            onPress={() => {
              if (disabled) return;
              try {
                onLaunch(workflowLaunchLine({ workflow: workflow.name || workflow.relativePath, inputs: {}, prompt }));
                onClose();
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : String(cause));
              }
            }}
          >
            {t('workflow.ui.startWorkflow', 'Start workflow')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  fields: { gap: theme.spacing(3) },
  error: { color: theme.colors.red },
}));
