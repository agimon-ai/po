import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  FolderIcon,
  InfoStrip,
  Input,
  ListRow,
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { RunnerCommandBarProps } from '../../../../../types/webRunners';
import { plainPunctuation, runnerFolderLabel, runnerFolders } from '../_lib/format';

/**
 * The phone's command bar: the command and Run on one line, the folder it runs
 * in on the row under it, chosen from a bottom sheet.
 */
export function RunnerCommandBar({
  command,
  onCommandChange,
  cwd,
  onCwdChange,
  sessionDirectory,
  folders,
  problem,
  problemCode,
  pending = false,
  onLaunch,
  defaultFolderOpen = false,
}: RunnerCommandBarProps) {
  const t = useT();
  const [folderOpen, setFolderOpen] = useState(defaultFolderOpen);
  const [path, setPath] = useState('');
  const pick = (next: string): void => {
    onCwdChange(next);
    setPath('');
    setFolderOpen(false);
  };
  const choices = ['', ...runnerFolders(folders, cwd, sessionDirectory)];
  // The folder is only at fault when the server said so; anything else is the command's.
  const folderInvalid = problem !== undefined && problemCode === 'folder_missing';
  const launch = (): void => {
    if (!pending) onLaunch();
  };
  const usePath = (): void => {
    if (path.trim() !== '') pick(path.trim());
  };

  return (
    <View style={styles.bar}>
      <View style={styles.line}>
        <View style={styles.grow}>
          <Input
            testID="runners-panel-command"
            accessibilityLabel={t('runner.ui.commandToRunLabel', 'Command to run')}
            size="lg"
            value={command}
            invalid={problem !== undefined && !folderInvalid}
            onChangeText={(text) => onCommandChange(plainPunctuation(text))}
            onSubmitEditing={launch}
            placeholder={t('runner.ui.aCommandLikePnpmDev', 'a command, like pnpm dev')}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="go"
          />
        </View>
        <Button
          testID="runners-panel-run"
          variant="primary"
          size="lg"
          loading={pending}
          loadingLabel={t('runner.ui.startingProgress', 'Starting…')}
          onPress={launch}
        >
          {pending
            ? t('runner.ui.startingProgress', 'Starting…')
            : command.trim() === ''
              ? t('runner.ui.openShellLabel', 'Open shell')
              : t('runner.ui.runLabel', 'Run')}
        </Button>
      </View>
      <ListRow
        leading={<FolderIcon size={14} color={folderInvalid ? 'red' : 'faint'} />}
        title={runnerFolderLabel(cwd, sessionDirectory, t)}
        description={t('runner.ui.runsInLabel', 'Runs in')}
        disclosure
        accessibilityLabel={t('runner.ui.runsInFolder', 'Runs in {folder}', {
          folder: runnerFolderLabel(cwd, sessionDirectory, t),
        })}
        onPress={() => setFolderOpen(true)}
      />
      {problem === undefined ? null : (
        <View accessibilityRole="alert" testID="runners-panel-problem">
          <InfoStrip message={problem} />
        </View>
      )}
      <Sheet open={folderOpen} onOpenChange={setFolderOpen}>
        <SheetContent>
          <SheetHeader closeLabel={t('runner.ui.closeFoldersLabel', 'Close folders')}>
            <SheetTitle>{t('runner.ui.runsInLabel', 'Runs in')}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <View>
              {choices.map((folder) => (
                <ListRow
                  key={folder}
                  title={
                    folder === ''
                      ? t('runner.ui.sessionDirectoryPicker', 'Session directory')
                      : runnerFolderLabel(folder, sessionDirectory, t)
                  }
                  description={
                    folder === ''
                      ? (sessionDirectory ?? t('runner.ui.whereSessionStarted', 'Where this session started'))
                      : folder
                  }
                  selected={folder === cwd}
                  onPress={() => pick(folder)}
                />
              ))}
            </View>
            <View style={styles.line}>
              <View style={styles.grow}>
                <Input
                  testID="runners-panel-cwd-path"
                  accessibilityLabel={t('runner.ui.anotherFolderLabel', 'Another folder')}
                  value={path}
                  onChangeText={(text) => setPath(plainPunctuation(text))}
                  onSubmitEditing={usePath}
                  placeholder={t('runner.ui.anotherFolderLikePackagesweb', 'another folder, like packages/web')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  returnKeyType="done"
                  style={styles.well}
                />
              </View>
              <Button
                testID="runners-panel-cwd-use"
                variant="outline"
                size="lg"
                disabled={path.trim() === ''}
                onPress={usePath}
              >
                {t('runner.ui.useFolder', 'Use folder')}
              </Button>
            </View>
          </SheetBody>
          <SheetFooter>
            {t(
              'runner.ui.aRelativeFolderStartsFromTheSessionDirectoryLabel',
              'A relative folder starts from the session directory.',
            )}
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  bar: { gap: theme.spacing(1.5) },
  line: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  grow: { flex: 1 },
  // ponytail: the sheet's own text input can drop the shared well inside SheetBody, so the folder field
  // restates it here; move this into Input if another sheet field shows the same thing.
  well: { borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.deep },
}));
