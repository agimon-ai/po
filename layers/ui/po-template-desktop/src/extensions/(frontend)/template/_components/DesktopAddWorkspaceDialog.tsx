import { useT, type WebTemplateRailActions } from '@agimon-ai/po-core/web';
import {
  Button,
  Checkbox,
  Textarea,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  OptionRow,
} from '@agimon-ai/po-web-components';
import {
  workspaceAdmissionStore,
  updateWorkspaceAdmission,
  discoverWorkspaceAdmission,
  type WorkspaceAdmissionDraft,
} from '@agimon-ai/po-web-dashboard';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState, type CSSProperties } from 'react';

import { DesktopFolderBrowser } from './DesktopFolderBrowser';

const SUGGESTION_DEBOUNCE_MS = 120;
const NO_HIGHLIGHT = -1;
const TRAILING_SEPARATORS = /\/+$/u;

function folderName(path: string): string {
  const trimmed = path.trim().replace(TRAILING_SEPARATORS, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1);
}

// ponytail: copied from po-template-advanced with its folder browser, as Elegant does too. Move one
// shared dialog into po-web-dashboard/views when a fourth template needs it.
/** Connects the durable draft and fenced discovery to the production presentation. */
export function DesktopAddWorkspaceDialog({
  suggestedPaths,
  actions,
}: {
  suggestedPaths: readonly string[];
  actions: WebTemplateRailActions;
}) {
  const draft = useStore(workspaceAdmissionStore, (state) => state);
  const path = draft.path ?? suggestedPaths[0] ?? '';
  const [suggestions, setSuggestions] = useState<{ path: string; directories: readonly string[] }>({
    path: '',
    directories: [],
  });
  useEffect(() => {
    const typed = path.trim();
    if (typed === '') return;
    let stale = false;
    const timer = setTimeout(async () => {
      const found = await actions.searchDirectories(typed);
      if (stale) return;
      setSuggestions({ path, directories: found.filter((directory) => directory !== typed) });
    }, SUGGESTION_DEBOUNCE_MS);
    return () => {
      stale = true;
      clearTimeout(timer);
    };
  }, [path, actions]);

  useEffect(() => discoverWorkspaceAdmission(path, actions.discoverWorkspaces), [path, actions.discoverWorkspaces]);
  return (
    <DesktopAddWorkspaceDialogView
      suggestions={path.trim() !== '' && suggestions.path === path ? suggestions.directories : []}
      suggestedPaths={suggestedPaths}
      actions={actions}
      draft={draft}
      updateDraft={updateWorkspaceAdmission}
    />
  );
}

/** Shared by runtime and deterministic approved-state stories. */
export function DesktopAddWorkspaceDialogView({
  suggestedPaths,
  actions,
  draft,
  updateDraft,
  style,
  suggestions = [],
}: {
  suggestedPaths: readonly string[];
  actions: WebTemplateRailActions;
  draft: WorkspaceAdmissionDraft;
  updateDraft: typeof updateWorkspaceAdmission;
  style?: CSSProperties;
  suggestions?: readonly string[];
}) {
  const t = useT();
  const { name, nameEdited, instructions, pending: busy, error, discovery } = draft;
  const path = draft.path ?? suggestedPaths[0] ?? '';
  const setName = (name: string): void => updateDraft({ name });
  const setNameEdited = (nameEdited: boolean): void => updateDraft({ nameEdited });
  const setPath = (path: string): void => updateDraft({ path });
  const [browsing, setBrowsing] = useState(false);
  const [highlight, setHighlight] = useState(NO_HIGHLIGHT);
  const pathInput = useRef<HTMLInputElement>(null);
  const shownName = nameEdited ? name : folderName(path);

  const changePath = (next: string): void => {
    if (busy) return;
    setPath(next);
    setHighlight(NO_HIGHLIGHT);
  };
  const pick = (directory: string): void => {
    changePath(`${directory}/`);
    pathInput.current?.focus();
  };
  const trimmedPath = path.trim().replace(TRAILING_SEPARATORS, '') || (path.trim() === '' ? '' : '/');
  const discovering =
    draft.discovering || (!!path.trim() && actions.discoverWorkspaces !== undefined && draft.discoveryPath !== path);
  const discoveryError = discovery && 'error' in discovery ? discovery.error : '';
  const declarations =
    discovery && 'declarations' in discovery && discovery.declarations.length > 0 ? discovery.declarations : undefined;
  const addedId = (name: string): string | undefined =>
    declarations?.find((entry) => entry.name === name)?.workspaceId ??
    draft.results.find((entry) => entry.name === name)?.workspaceId;
  const selected =
    declarations
      ?.filter((entry) => draft.checked.includes(entry.name) && !addedId(entry.name))
      .map((entry) => entry.name) ?? [];
  const manual = !declarations && !discovering && !discoveryError;
  const canSubmit =
    !busy &&
    !discovering &&
    !discoveryError &&
    (declarations
      ? selected.length > 0 && actions.addDeclaredWorkspaces !== undefined
      : trimmedPath !== '' || shownName.trim() !== '');
  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    if (declarations) {
      await actions.addDeclaredWorkspaces?.({
        path: discovery && 'root' in discovery ? discovery.root : trimmedPath,
        names: selected,
      });
      return;
    }
    await actions.addWorkspace({
      ...(instructions === '' ? {} : { instructions }),
      name: shownName.trim(),
      ...(trimmedPath === '' ? {} : { path: trimmedPath }),
    });
  };

  return (
    <Dialog open onOpenChange={(next) => !next && !busy && actions.closeAddWorkspace()}>
      <DialogContent style={style} width="md" data-testid="add-workspace-dialog" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t('templateDesktop.addWorkspace.title', 'Add workspace')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <label htmlFor="add-workspace-root" className="flex flex-col gap-1">
            <span className="text-base font-medium text-po-dim">
              {t('templateDesktop.addWorkspace.folder', 'Folder')}
            </span>
            <span className="flex items-center gap-1.5">
              <Input
                id="add-workspace-root"
                ref={pathInput}
                data-testid="add-workspace-root"
                value={path}
                autoFocus
                disabled={busy}
                onChange={(event) => changePath(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'ArrowDown' && suggestions.length > 0) {
                    event.preventDefault();
                    setHighlight((current) => (current + 1) % suggestions.length);
                  } else if (event.key === 'ArrowUp' && suggestions.length > 0) {
                    event.preventDefault();
                    setHighlight((current) => (current <= 0 ? suggestions.length - 1 : current - 1));
                  } else if (event.key === 'Enter') {
                    const chosen = highlight === NO_HIGHLIGHT ? undefined : suggestions[highlight];
                    if (chosen === undefined) void submit();
                    else pick(chosen);
                  }
                }}
                placeholder="~/workspace/my-project"
                className="min-w-0 flex-1 font-mono"
              />
              <Button
                variant={browsing ? 'subtle' : 'outline'}
                size="md"
                data-testid="add-workspace-browse"
                aria-pressed={browsing}
                disabled={busy}
                onClick={() => setBrowsing((open) => !open)}
              >
                {t('templateDesktop.addWorkspace.browse', 'Browse')}
              </Button>
            </span>
          </label>
          {browsing ? (
            <DesktopFolderBrowser
              {...(trimmedPath.startsWith('/') ? { start: trimmedPath } : {})}
              listDirectory={actions.listDirectory}
              onSelect={(selected) => {
                changePath(selected);
                setBrowsing(false);
              }}
            />
          ) : suggestions.length > 0 ? (
            <div
              role="listbox"
              aria-label={t('templateDesktop.addWorkspace.matchingDirectories', 'matching directories')}
              data-testid="add-workspace-suggestions"
              className="max-h-40 overflow-y-auto rounded border border-po-border bg-po-deep p-1"
            >
              {suggestions.map((directory, index) => (
                <OptionRow
                  key={directory}
                  density="compact"
                  active={index === highlight}
                  data-testid="add-workspace-suggestion"
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setHighlight(index)}
                  onClick={() => pick(directory)}
                  className="w-full px-2.5 py-1 "
                >
                  {directory}
                </OptionRow>
              ))}
            </div>
          ) : null}
          {suggestedPaths.length > 0 ? (
            <div className="flex flex-wrap gap-1">
              {suggestedPaths.slice(0, 4).map((suggested) => (
                <Button
                  key={suggested}
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => changePath(suggested)}
                >
                  {suggested}
                </Button>
              ))}
            </div>
          ) : null}
          {discovering ? (
            <p role="status" className="text-sm text-po-dim">
              {t('templateDesktop.addWorkspace.discovering', 'Reading workspace declarations…')}
            </p>
          ) : null}
          {discoveryError ? (
            <p role="alert" className="text-sm text-po-red">
              {discoveryError}
            </p>
          ) : null}
          {declarations ? (
            <fieldset className="flex min-w-0 flex-col gap-1">
              <legend className="mb-1 text-base font-medium text-po-hi">
                {t('templateDesktop.addWorkspace.workspaces', 'Workspaces')}
              </legend>
              <p className="mb-1 text-sm text-po-dim">
                {t('templateDesktop.addWorkspace.declaredHint', 'Declared in .po/config.yaml. Choose which to add.')}
              </p>
              {declarations.map((entry, index) => {
                const isAdded = addedId(entry.name) !== undefined;
                const on = isAdded || draft.checked.includes(entry.name);
                const rowError = draft.results.find((result) => result.name === entry.name)?.error;
                return (
                  <div
                    key={entry.name}
                    data-checked={on}
                    className="rounded-sm px-2 py-1.5 data-[checked=true]:bg-po-tint-green"
                  >
                    <label
                      htmlFor={`add-workspace-declaration-${index}`}
                      className="flex min-w-0 cursor-pointer items-start gap-2.5"
                    >
                      <Checkbox
                        id={`add-workspace-declaration-${index}`}
                        checked={on}
                        disabled={isAdded || busy}
                        onCheckedChange={() =>
                          updateDraft({
                            checked: on
                              ? draft.checked.filter((name) => name !== entry.name)
                              : [...draft.checked, entry.name],
                          })
                        }
                        className="mt-1"
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="text-base font-semibold text-po-hi">{entry.name}</span>
                        <span className="truncate text-sm text-po-dim" title={entry.instructions}>
                          {entry.instructions}
                        </span>
                        {rowError ? (
                          <span role="alert" className="text-sm text-po-red">
                            {rowError}
                          </span>
                        ) : null}
                      </span>
                      {isAdded ? (
                        <span className="text-sm text-po-dim">{t('templateDesktop.addWorkspace.added', 'Added')}</span>
                      ) : null}
                    </label>
                  </div>
                );
              })}
            </fieldset>
          ) : manual ? (
            <>
              <label htmlFor="add-workspace-name" className="flex flex-col gap-1">
                <span className="text-base font-medium text-po-dim">
                  {t('templateDesktop.addWorkspace.name', 'Name')}
                </span>
                <Input
                  id="add-workspace-name"
                  data-testid="add-workspace-name"
                  value={shownName}
                  disabled={busy}
                  onChange={(event) => {
                    setNameEdited(true);
                    setName(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submit();
                  }}
                  placeholder="my-project"
                />
              </label>
              <label htmlFor="add-workspace-instructions" className="flex flex-col gap-1">
                <span className="text-base font-medium text-po-dim">
                  {t('templateDesktop.addWorkspace.instructions', 'Instructions')}{' '}
                  <span className="font-normal">{t('templateDesktop.addWorkspace.optional', '(optional)')}</span>
                </span>
                <Textarea
                  id="add-workspace-instructions"
                  rows={3}
                  value={instructions}
                  disabled={busy}
                  onChange={(event) => updateDraft({ instructions: event.target.value })}
                />
                <span className="text-sm text-po-dim">
                  {t('templateDesktop.addWorkspace.instructionsHint', 'For main sessions in this workspace.')}
                </span>
              </label>
            </>
          ) : null}
          {manual && trimmedPath === '' && shownName.trim() !== '' ? (
            <p data-testid="add-workspace-default-hint" className="text-sm text-po-dim">
              {t('templateDesktop.addWorkspace.defaultHint', 'creates ~/.po/workspace/{name}', {
                name: shownName.trim(),
              })}
            </p>
          ) : null}
          {error ? (
            <pre className="max-h-28 overflow-y-auto rounded border border-po-edge-red bg-po-tint-red/40 px-2.5 py-2 text-sm whitespace-pre-wrap text-po-red">
              {error}
            </pre>
          ) : null}
          <DialogFooter>
            <Button variant="outline" onClick={() => actions.closeAddWorkspace()} disabled={busy}>
              {t('templateDesktop.addWorkspace.cancel', 'Cancel')}
            </Button>
            <Button
              variant="primary"
              data-testid="add-workspace-confirm"
              onClick={() => void submit()}
              disabled={!canSubmit}
            >
              {busy
                ? t('templateDesktop.addWorkspace.adding', 'Adding…')
                : declarations
                  ? selected.length === 1
                    ? t('templateDesktop.addWorkspace.addOne', 'Add {count} workspace', { count: selected.length })
                    : t('templateDesktop.addWorkspace.addMany', 'Add {count} workspaces', { count: selected.length })
                  : t('templateDesktop.addWorkspace.title', 'Add workspace')}
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
