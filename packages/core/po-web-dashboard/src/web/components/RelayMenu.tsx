import {
  Dialog,
  DialogContent,
  DialogTitle,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState, type ComponentProps } from 'react';

import { accountStore } from '../stores/accountStore';
import { AccountMenu, AccountTrigger, SwitchTeam, type TeamChoice } from './AccountJourney';
import { openRelay, stopBeforeSwitch, switchVerifiedTeam, type useAccountRelay } from './accountRelay';

export function RelayMenu({
  snapshot,
  compact,
  settings,
}: {
  snapshot: NonNullable<ReturnType<typeof useAccountRelay>>;
  compact: boolean;
  settings: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState<TeamChoice>();
  const [state, change] = useState<ComponentProps<typeof SwitchTeam>['state']>('confirm');
  const busy = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function confirm(stop: boolean) {
    const { bridge } = accountStore.state;
    if (!bridge || busy.current || !target) return;
    busy.current = true;
    const current = () =>
      mounted.current && accountStore.state.bridge === bridge && accountStore.state.account === snapshot.account;
    let stopping = stop;
    try {
      if (stop) {
        change('waiting');
        if (!(await stopBeforeSwitch())) {
          change('confirm');
          return;
        }
        stopping = false;
      }
      change('switching');
      await switchVerifiedTeam(bridge, snapshot.account, target.org, current);
      setTarget(undefined);
    } catch {
      change(stopping ? 'failed' : 'switchFailed');
    } finally {
      busy.current = false;
    }
  }
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <span>
            <AccountTrigger account={snapshot} compact={compact} open={open} onClick={() => setOpen(true)} />
          </span>
        </PopoverTrigger>
        <PopoverContent side="top" className="w-auto p-0">
          <AccountMenu
            account={snapshot}
            choose={(team) => {
              setOpen(false);
              change('confirm');
              setTarget(team);
            }}
            remote={() => {
              setOpen(false);
              openRelay();
            }}
            settings={() => {
              setOpen(false);
              settings();
            }}
          />
        </PopoverContent>
      </Popover>
      {target && (
        <Dialog
          open
          onOpenChange={(value) => {
            if (!value && !busy.current) setTarget(undefined);
          }}
        >
          <DialogContent className="max-w-md border-0 bg-transparent p-0">
            <DialogTitle className="sr-only">{target.name}</DialogTitle>
            <SwitchTeam
              source={snapshot.team.name}
              target={target.name}
              access={snapshot.access}
              state={state}
              confirm={(stop) => void confirm(stop)}
              cancel={() => setTarget(undefined)}
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
