import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  ChevronDownIcon,
  cn,
  FolderIcon,
  Input,
  PickerContent,
  Popover,
  PopoverTrigger,
  Spinner,
  type PickerItem,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { RunnerCommandBarProps } from '../../../../../types/webRunners';
import { runnerFolderLabel, runnerFolders } from '../_lib/format';

/**
 * The one place a runner starts: a command, the folder it runs in, and Run.
 * An empty command opens a plain shell in that folder instead.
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
  const label = runnerFolderLabel(cwd, sessionDirectory, t);
  // The folder is only at fault when the server said so; anything else is the command's.
  const folderInvalid = problem !== undefined && problemCode === 'folder_missing';
  const commandInvalid = problem !== undefined && !folderInvalid;
  const launch = (): void => {
    if (!pending) onLaunch();
  };
  const pick = (next: string): void => {
    onCwdChange(next);
    setPath('');
    setFolderOpen(false);
  };
  const items: PickerItem[] = [
    {
      value: '',
      title: t('runner.ui.sessionDirectoryPicker', 'Session directory'),
      subtitle: sessionDirectory ?? t('runner.ui.whereSessionStarted', 'Where this session started'),
    },
    ...runnerFolders(folders, cwd, sessionDirectory).map((folder) => ({
      value: folder,
      title: runnerFolderLabel(folder, sessionDirectory, t),
      subtitle: folder,
    })),
  ];

  return (
    <div className="flex shrink-0 flex-col gap-1.5 border-b border-po-border-soft px-3 py-3 @lg:px-6">
      <div className="flex flex-wrap items-center gap-2 @lg:flex-nowrap">
        <span className="relative flex min-w-0 flex-1 basis-full items-center @lg:basis-auto">
          <span aria-hidden className="pointer-events-none absolute left-3 font-mono text-base text-po-faint">
            $
          </span>
          <Input
            size="lg"
            data-testid="runners-panel-command"
            aria-label={t('runner.ui.commandToRunLabel', 'Command to run')}
            value={command}
            aria-invalid={commandInvalid ? true : undefined}
            placeholder={t('runner.ui.aCommandLikePnpmDev', 'a command, like pnpm dev')}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => onCommandChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') launch();
            }}
            className="w-full pl-7 font-mono"
          />
        </span>
        <Popover open={folderOpen} onOpenChange={setFolderOpen}>
          <PopoverTrigger asChild>
            <Button
              variant="outline"
              size="lg"
              data-testid="runners-panel-cwd"
              aria-label={t('runner.ui.runsInFolder', 'Runs in {folder}', { folder: label })}
              aria-invalid={folderInvalid ? true : undefined}
              title={cwd === '' ? sessionDirectory : cwd}
              className={cn('max-w-1/2 gap-1.5 px-3 font-mono', folderInvalid && 'border-po-edge-red text-po-red')}
            >
              <FolderIcon className="h-3.5 w-3.5 shrink-0 text-po-faint" />
              <span className="truncate">{label}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
            </Button>
          </PopoverTrigger>
          <PickerContent
            side="bottom"
            align="end"
            title={t('runner.ui.runsInLabel', 'Runs in')}
            items={items}
            value={[cwd]}
            onSelect={pick}
            footer={
              <span className="relative flex items-center px-3 py-2">
                <FolderIcon className="pointer-events-none absolute left-6 h-3.5 w-3.5 text-po-faint" />
                <Input
                  data-testid="runners-panel-cwd-path"
                  aria-label={t('runner.ui.anotherFolderLabel', 'Another folder')}
                  value={path}
                  placeholder={t('runner.ui.anotherFolderLikePackagesweb', 'another folder, like packages/web')}
                  spellCheck={false}
                  onChange={(event) => setPath(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && path.trim() !== '') pick(path.trim());
                  }}
                  className="w-full pl-9 font-mono"
                />
              </span>
            }
          />
        </Popover>
        <Button
          variant="primary"
          size="lg"
          data-testid="runners-panel-run"
          disabled={pending}
          aria-busy={pending ? true : undefined}
          onClick={launch}
          className="gap-1.5"
        >
          {pending ? <Spinner /> : null}
          {pending
            ? t('runner.ui.startingProgress', 'Starting…')
            : command.trim() === ''
              ? t('runner.ui.openShellLabel', 'Open shell')
              : t('runner.ui.runLabel', 'Run')}
        </Button>
      </div>
      {problem === undefined ? null : (
        <span
          role="alert"
          data-testid="runners-panel-problem"
          className="flex items-center gap-1.5 text-sm text-po-red"
        >
          <AlertIcon className="size-3.5 shrink-0" />
          {problem}
        </span>
      )}
    </div>
  );
}
