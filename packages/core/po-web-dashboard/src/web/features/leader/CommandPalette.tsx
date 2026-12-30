import { useT, type LeaderBindingContribution, type TransientTab } from '@agimon-ai/po-core/web';
import {
  cn,
  CommandEmpty,
  CommandFooter,
  CommandGroupLabel,
  CommandHeader,
  CommandInput,
  CommandItem,
  CommandItemLabel,
  CommandList,
  Dialog,
  DialogContent,
  DialogTitle,
  Kbd,
  OptionLabel,
  OptionRow,
  StatusBadge,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';

import { type LeaderOption, leaderGroup } from '../../lib/leaderTree';
import { paletteCommands, pluginLeaderBindings } from '../../lib/pluginRegistry';
import { focusPrompt } from '../../lib/promptFocus';
import { sendFrame } from '../../lib/transport';
import { closePalette, paletteStore, setPalettePath, togglePalette } from '../../stores/paletteStore';
import { sessionsStore } from '../../stores/sessionsStore';
import { activateInWindow, runCommand, sessionStoreFor, toggleMode, useActiveSession } from '../../stores/sessionStore';
import { openTransientTab } from '../../stores/transientTabsStore';
import { useOpenTab } from '../../stores/useOpenTab';
import { useWebPluginRegistry } from '../../stores/useWebPluginRegistry';

const LEADER_PREFIX = 'SPC';
const SEARCH_KEY = '/';
const LEADER_KEY = /^[a-z0-9]$/;
// ponytail: mode toggle bindings still declare `mode <id>`; the palette routes them to the modes API here.
// Upgrade path: a typed `mode` field on LeaderBindingContribution if more callers need it.
const MODE_COMMAND = /^\/?mode\s+(\S+)$/;

function pathLabel(keys: readonly string[]): string {
  return [LEADER_PREFIX, ...keys].join(' ');
}

/**
 * Leader Space, as much of it as a browser can honestly show.
 *
 * The session's own leader tree never reaches an RPC client, so the tree here
 * is what the installed web plugins declared: each package's cockpit half of
 * the key paths its TUI documents. Keys walk the tree the way the TUI does,
 * backspace climbs, and the slash search is the road to the commands no
 * package has put on a key. The surface is a modal dialog, so focus comes
 * back to wherever it was (usually the composer) when it closes.
 */
export function CommandPalette() {
  const t = useT();
  useWebPluginRegistry();
  const commands = useActiveSession((state) => state.commands);
  const { open, path } = useStore(paletteStore);
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  const openTab = useOpenTab();
  // Leader keys reach the same temporary tabs the activity dock opens, so a
  // group without a declared tab is still one key path away.
  const openTransient = (tab: TransientTab): void => {
    if (activeId === null) return;
    openTransientTab(activeId, tab);
    openTab(tab.id);
  };
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState(0);
  const surface = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      // ctrl+k is the browser-friendly binding; ctrl+space mirrors the TUI's
      // global leader key. Space in an empty composer opens it too.
      const leaderKey = event.key === 'k' || event.key === ' ';
      if (leaderKey && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        togglePalette();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Every opening starts at the root with an empty search. Adjusted during
  // render rather than in an effect so the palette never paints the previous
  // search for a frame.
  const [wasOpen, setWasOpen] = useState(open);
  if (wasOpen !== open) {
    setWasOpen(open);
    if (open) {
      setSearch('');
      setSelected(0);
    }
  }

  const keys = useMemo(() => path.split(''), [path]);
  const bindings = pluginLeaderBindings();
  const group = leaderGroup(bindings, keys) ?? leaderGroup(bindings, []);
  const options = group?.options ?? [];

  const needle = search.trim().toLowerCase();
  const searching = needle.length > 0;
  const matches = useMemo(
    () => (searching ? commands.filter((entry) => entry.name.toLowerCase().includes(needle)) : []),
    [commands, needle, searching],
  );
  const pluginEntries = keys.length === 0 && !searching ? paletteCommands() : [];

  const rowCount = searching ? matches.length : options.length;
  const cursor = Math.min(selected, Math.max(rowCount - 1, 0));
  const current = searching ? undefined : options[cursor];
  const currentMatch = searching ? matches[cursor] : undefined;

  const flipByKey = async (mode: string, sessionId: string | null): Promise<void> => {
    const record = sessionStoreFor(sessionId).state.modes?.modes.find(({ id }) => id === mode);
    if (sessionId !== null && record?.activation === 'inactive' && (await activateInWindow(mode, sessionId))) return;
    await toggleMode(mode, sessionId);
  };

  const fire = (binding: LeaderBindingContribution): void => {
    closePalette();
    if ('command' in binding) {
      const mode = MODE_COMMAND.exec(binding.command.trim())?.[1];
      if (mode === undefined) runCommand(binding.command);
      else void flipByKey(mode, activeId);
      return;
    }
    binding.run({ sessionId: activeId, openTab, openTransientTab: openTransient, sendSessionFrame: sendFrame });
  };

  const descend = (option: LeaderOption, from: readonly string[] = keys): void => {
    if (option.binding) {
      fire(option.binding);
      return;
    }
    setPalettePath([...from, option.key].join(''));
    setSelected(0);
  };

  const climb = (): void => {
    if (keys.length === 0) {
      closePalette();
      return;
    }
    setPalettePath(keys.slice(0, -1).join(''));
    setSelected(0);
  };

  const invoke = (name: string): void => {
    closePalette();
    runCommand(name);
  };

  const runPluginCommand = (id: string): void => {
    const command = paletteCommands().find((candidate) => candidate.id === id);
    if (!command) return;
    closePalette();
    command.run({ sessionId: activeId, openTab, openTransientTab: openTransient, sendSessionFrame: sendFrame });
  };

  const onSurfaceKey = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    // The search box handles its own keys; letters typed there are text.
    if (event.target === searchInput.current) return;
    if (event.key === 'Backspace') {
      event.preventDefault();
      climb();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSelected(Math.min(cursor + 1, Math.max(rowCount - 1, 0)));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelected(Math.max(cursor - 1, 0));
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (current) descend(current);
      return;
    }
    if (event.key === SEARCH_KEY) {
      event.preventDefault();
      searchInput.current?.focus();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key.toLowerCase();
    if (!LEADER_KEY.test(key)) return;
    const option = options.find((candidate) => candidate.key === key);
    if (!option) return;
    event.preventDefault();
    descend(option);
  };

  const onSearchKey = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSelected(Math.min(cursor + 1, Math.max(rowCount - 1, 0)));
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSelected(Math.max(cursor - 1, 0));
      return;
    }
    if (event.key === 'Enter' && currentMatch) {
      event.preventDefault();
      invoke(currentMatch.name);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) closePalette();
      }}
    >
      <DialogContent
        ref={surface}
        width="lg"
        data-testid="palette"
        data-path={path}
        aria-describedby={undefined}
        onKeyDown={onSurfaceKey}
        // The palette owns the keyboard: focus lands on the surface, not the
        // search box, so a typed letter is a leader key rather than filter text.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          surface.current?.focus();
        }}
        // Opened by a shortcut, so there is no trigger to restore focus to.
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focusPrompt();
        }}
        // Escape in a live search clears the search; only an empty one closes.
        onEscapeKeyDown={(event) => {
          if (searching && document.activeElement === searchInput.current) {
            event.preventDefault();
            setSearch('');
            setSelected(0);
            surface.current?.focus();
          }
        }}
        className="top-[12vh] w-[720px] max-w-[92vw] translate-y-0"
      >
        <DialogTitle className="sr-only">{t('webDashboard.palette.title', 'Leader Space')}</DialogTitle>
        <CommandHeader className="gap-3 px-4 py-3">
          <StatusBadge tone="accent" size="xs">
            {LEADER_PREFIX}
          </StatusBadge>
          <span data-testid="palette-path" className="text-base font-semibold text-po-hi">
            {keys.length === 0
              ? t('webDashboard.palette.title', 'Leader Space')
              : `${keys.join(' ')} · ${group?.label ?? ''}`}
          </span>
          <CommandInput
            ref={searchInput}
            data-testid="palette-filter"
            value={search}
            autoFocus={false}
            placeholder={t('webDashboard.palette.searchPlaceholder', '/ search commands…')}
            onChange={(event) => {
              setSearch(event.target.value);
              setSelected(0);
            }}
            onKeyDown={onSearchKey}
            className="text-right"
          />
          <span data-testid="palette-count" className="text-sm text-po-dim">
            {rowCount}
          </span>
        </CommandHeader>

        <div className="flex min-h-[260px] flex-col sm:flex-row">
          <CommandList
            data-testid="palette-keys"
            className="w-full shrink-0 gap-0 border-b border-po-border p-1 sm:w-[280px] sm:border-r sm:border-b-0"
          >
            {searching ? (
              matches.length === 0 ? (
                <CommandEmpty data-testid="palette-no-match">
                  {t('webDashboard.palette.noMatch', 'no command matches')}
                </CommandEmpty>
              ) : (
                matches.map((command, index) => (
                  <CommandItem
                    key={command.name}
                    data-testid={`palette-sub-${command.name}`}
                    active={index === cursor}
                    onMouseEnter={() => setSelected(index)}
                    onClick={() => invoke(command.name)}
                    className={cn('w-full gap-2.5 px-3 py-1.5', index === cursor && 'bg-po-magenta/10')}
                  >
                    <span className="text-base font-semibold text-po-hi">/{command.name}</span>
                    <CommandItemLabel className="text-sm text-po-dim">{command.description}</CommandItemLabel>
                  </CommandItem>
                ))
              )
            ) : options.length === 0 ? (
              <CommandEmpty data-testid="palette-empty">
                {keys.length === 0
                  ? t(
                      'webDashboard.palette.noKeys',
                      'no package in this bundle registered leader keys · / searches the session’s commands',
                    )
                  : t('webDashboard.palette.nothingBound', 'nothing bound under this key')}
              </CommandEmpty>
            ) : (
              options.map((option, index) => (
                <CommandItem
                  key={option.key}
                  data-testid={`palette-item-${index}`}
                  data-key={option.key}
                  active={index === cursor}
                  onMouseEnter={() => setSelected(index)}
                  onClick={() => descend(option)}
                  className={cn('w-full gap-2.5 px-3 py-1.5', index === cursor && 'bg-po-magenta/10')}
                >
                  <Kbd
                    className={cn(
                      'w-5 text-center',
                      index === cursor ? 'bg-po-deep text-po-magenta' : 'bg-po-deep text-po-dim',
                    )}
                  >
                    {option.key}
                  </Kbd>
                  <CommandItemLabel>{option.label}</CommandItemLabel>
                  {option.binding ? null : (
                    <span className="text-sm text-po-dim">
                      {option.children.length === 1
                        ? t('webDashboard.palette.oneKey', '{count} key', { count: 1 })
                        : t('webDashboard.palette.keys', '{count} keys', { count: option.children.length })}
                    </span>
                  )}
                </CommandItem>
              ))
            )}
            {pluginEntries.length > 0 ? (
              <>
                <CommandGroupLabel>{t('webDashboard.palette.plugins', 'plugins')}</CommandGroupLabel>
                {pluginEntries.map((command) => (
                  <CommandItem
                    key={command.id}
                    data-testid={`palette-plugin-${command.id}`}
                    onClick={() => runPluginCommand(command.id)}
                    className="w-full gap-2.5 px-3 py-1.5 hover:bg-po-magenta/10"
                  >
                    <CommandItemLabel>{command.title}</CommandItemLabel>
                    {command.description ? (
                      <span className="truncate text-sm text-po-dim">{command.description}</span>
                    ) : null}
                  </CommandItem>
                ))}
              </>
            ) : null}
          </CommandList>

          <div data-testid="palette-detail" className="hidden min-w-0 flex-1 flex-col gap-2 px-4 py-3 sm:flex">
            {currentMatch ? (
              <>
                <span className="text-base font-semibold text-po-hi">/{currentMatch.name}</span>
                <span className="text-sm text-po-dim">{currentMatch.description}</span>
              </>
            ) : null}
            {current ? (
              <>
                <div className="flex items-center gap-2">
                  <span className="text-sm font-semibold text-po-magenta">{pathLabel([...keys, current.key])}</span>
                  <span className="text-sm text-po-hi">{current.label}</span>
                </div>
                {current.detail ? <span className="text-sm text-po-dim">{current.detail}</span> : null}
                {current.binding ? (
                  <span data-testid="palette-target" className="text-base font-semibold text-po-hi">
                    {'command' in current.binding
                      ? `/${current.binding.command}`
                      : t('webDashboard.palette.inCockpit', 'in the cockpit')}
                  </span>
                ) : (
                  <div className="flex flex-col gap-1">
                    {current.children.map((child) => (
                      <OptionRow
                        key={child.key}
                        data-testid={`palette-child-${child.key}`}
                        onClick={() => descend(child, [...keys, current.key])}
                        className="min-h-0 gap-3 border-po-border-soft bg-po-deep px-3 py-1.5 hover:border-po-blue/50"
                      >
                        <span className="w-5 text-center text-xs font-semibold text-po-magenta">{child.key}</span>
                        <span className="text-base font-semibold text-po-hi">{child.label}</span>
                        <OptionLabel className="truncate text-sm text-po-dim">{child.detail}</OptionLabel>
                      </OptionRow>
                    ))}
                  </div>
                )}
              </>
            ) : null}
          </div>
        </div>

        <CommandFooter className="px-4 py-2.5">
          <span className="flex items-center gap-1.5 text-sm text-po-dim">
            {searching ? (
              <>
                <Kbd>↑↓</Kbd> {t('webDashboard.palette.hint.move', 'move')} ·{' '}
                <Kbd>{t('webDashboard.session.keyEnter', 'enter')}</Kbd> {t('webDashboard.palette.hint.run', 'run')} ·{' '}
                <Kbd>{t('webDashboard.session.keyEsc', 'esc')}</Kbd>{' '}
                {t('webDashboard.palette.hint.backToKeys', 'back to keys')}
              </>
            ) : (
              <>
                {t('webDashboard.palette.hint.keysWalk', 'keys walk')} · <Kbd>⌫</Kbd>{' '}
                {t('webDashboard.palette.hint.up', 'up')} · <Kbd>{t('webDashboard.session.keyEnter', 'enter')}</Kbd>{' '}
                {t('webDashboard.palette.hint.select', 'select')} · <Kbd>/</Kbd>{' '}
                {t('webDashboard.palette.hint.search', 'search')} · <Kbd>{t('webDashboard.session.keyEsc', 'esc')}</Kbd>{' '}
                {t('webDashboard.palette.hint.close', 'close')}
              </>
            )}
          </span>
          <span className="text-sm text-po-dim">
            {t('webDashboard.palette.footerCounts', '{keys} keys · {commands} commands', {
              keys: bindings.length,
              commands: commands.length,
            })}
          </span>
        </CommandFooter>
      </DialogContent>
    </Dialog>
  );
}
