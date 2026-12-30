/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * looking for a bare `const meta`, so the export is not named at the point of
 * definition. One frame per state of the bar, each live: typing and picking
 * work, and Run only records that it was pressed.
 */
import { type ReactNode, useState } from 'react';

import type { RunnerCommandBarProps } from '../../../../../types/webRunners';
import { RunnerCommandBar } from './RunnerCommandBar';

const SESSION_DIRECTORY = '/Users/po/workspace/po';
const FOLDERS = [`${SESSION_DIRECTORY}/packages/web`, `${SESSION_DIRECTORY}/docs`];

type BarState = Pick<RunnerCommandBarProps, 'cwd' | 'problem' | 'problemCode' | 'pending' | 'defaultFolderOpen'> & {
  command?: string;
};

function Bar({
  command: initialCommand = '',
  cwd: initialCwd,
  problem,
  problemCode,
  pending,
  defaultFolderOpen,
}: BarState) {
  const [command, setCommand] = useState(initialCommand);
  const [cwd, setCwd] = useState(initialCwd);
  return (
    <RunnerCommandBar
      command={command}
      onCommandChange={setCommand}
      cwd={cwd}
      onCwdChange={setCwd}
      sessionDirectory={SESSION_DIRECTORY}
      folders={FOLDERS}
      {...(problem === undefined ? {} : { problem })}
      {...(problemCode === undefined ? {} : { problemCode })}
      {...(pending === undefined ? {} : { pending })}
      {...(defaultFolderOpen === undefined ? {} : { defaultFolderOpen })}
      onLaunch={() => undefined}
    />
  );
}

function Frame({ caption, tall = false, children }: { caption: string; tall?: boolean; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm text-po-dim">{caption}</span>
      <div
        className={`flex w-full max-w-[1000px] flex-col rounded-md border border-po-border bg-po-bg ${tall ? 'h-[380px]' : ''}`}
      >
        {children}
      </div>
    </div>
  );
}

const meta = {
  title: 'Runner/RunnerCommandBar',
  component: RunnerCommandBar,
  tags: ['style-system'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <Frame caption="1. Nothing typed: Open shell starts a plain shell in the session directory (po)">
        <Bar cwd="" />
      </Frame>
      <Frame caption="2. A command typed: Run starts pnpm dev in po, on its own terminal, and the panel shows it">
        <Bar command="pnpm dev" cwd="" />
      </Frame>
      <Frame
        caption="3. The folder chip opened: the session directory, the folders runners already use, or type another"
        tall
      >
        <Bar command="pnpm dev" cwd="" defaultFolderOpen />
      </Frame>
      <Frame caption="4. Another folder picked: Run starts pnpm dev in po/packages/web">
        <Bar command="pnpm dev" cwd={`${SESSION_DIRECTORY}/packages/web`} />
      </Frame>
      <Frame caption="5. A folder that does not exist: nothing starts, the command stays, the chip and the line say why">
        <Bar command="pnpm dev" cwd="pkgs" problem="That folder does not exist: pkgs" problemCode="folder_missing" />
      </Frame>
      <Frame caption="6. The command could not start: only the command is marked">
        <Bar command="pnpx nope" cwd="" problem="spawn pnpx ENOENT" problemCode="start_failed" />
      </Frame>
      <Frame caption="7. Starting: Run waits so a second press cannot start a second runner">
        <Bar command="pnpm dev" cwd="" pending />
      </Frame>
    </div>
  ),
};

/** The same frames in a 390px panel, the narrowest the dock gets. */
export const Narrow = { render: () => <div className="w-[438px]">{Playground.render()}</div> };
