import { useT } from '@agimon-ai/po-core/web';
import type { SettingsPanelProps } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useRef, useState } from 'react';

import { SAFE_DOMAIN_NAME } from '../../../../types/domains';
import { PLUGIN_UPLOAD_MAX_BYTES, type PluginSettingsView } from '../../../../types/webDomainSettings';
import {
  changePluginSettings,
  installPluginUpload,
  type PluginSettingsResult,
  previewPluginUpload,
  readPluginSettings,
} from '../_lib/pluginSettingsApi';
import { AddPluginsDialog } from './AddPluginsDialog';
import { NewDomainDialog } from './NewDomainDialog';
import { type PluginSettingsStatus, PluginSettingsView as View, STANDALONE_TAB } from './PluginSettingsPanel';
import { UploadPluginDialog, type UploadPluginStep } from './UploadPluginDialog';

const EMPTY_VIEW: PluginSettingsView = { domains: [], plugins: [] };

/** Why a typed domain name cannot be used, or nothing when it can (or is still empty). */
function domainNameProblem(name: string, view: PluginSettingsView, t: ReturnType<typeof useT>): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  if (!SAFE_DOMAIN_NAME.test(trimmed))
    return t(
      'domain.ui.useLettersNumbersDotsDashesOrUnderscoresWith',
      'Use letters, numbers, dots, dashes or underscores, with no spaces.',
    );
  if (view.domains.some((domain) => domain.name === trimmed))
    return t('domain.ui.aDomainNamedAlreadyExists', 'A domain named {name} already exists.', { name: trimmed });
  return undefined;
}

/**
 * Settings > Plugins, wired to the `plugin-settings` API. Reads use the plain transport; every
 * write uses the step-up transport and answers with the whole page, which replaces local state.
 * With `workspaceId` the page edits that workspace's own domains; uploads stay with the computer.
 */
export function PluginSettingsPage({
  request,
  requestWithStepUp,
  workspaceId,
}: SettingsPanelProps & { workspaceId?: string }) {
  const t = useT();
  const [status, setStatus] = useState<PluginSettingsStatus>({ kind: 'loading' });
  const [view, setView] = useState<PluginSettingsView>(EMPTY_VIEW);
  const [selected, setSelected] = useState<string>(STANDALONE_TAB);
  const [notice, setNotice] = useState<string>();
  const [adding, setAdding] = useState<{ domain: string; selected: string[] }>();
  const [creating, setCreating] = useState<{ name: string; description: string; error?: string }>();
  const [upload, setUpload] = useState<{ open: boolean; step: UploadPluginStep }>({
    open: false,
    step: { kind: 'choose' },
  });
  const archive = useRef<File | undefined>(undefined);

  const load = useCallback(async () => {
    const result = await readPluginSettings(request, workspaceId);
    if ('error' in result) {
      setStatus({ kind: 'error', error: result.error });
      return;
    }
    setView(result.value);
    setStatus({ kind: 'ready' });
    setSelected((current) =>
      current !== STANDALONE_TAB || result.value.domains.length === 0 ? current : result.value.domains[0]!.name,
    );
  }, [request, workspaceId]);

  useEffect(() => {
    // Reading the person's plugins is the external sync; the state it sets arrives after the request.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
  }, [load]);

  /** Takes a write's answer: the new page, or why nothing changed. */
  const apply = (result: PluginSettingsResult<PluginSettingsView>): boolean => {
    if ('error' in result) {
      setNotice(result.error);
      return false;
    }
    setView(result.value);
    setNotice(undefined);
    return true;
  };

  const change = async (route: Parameters<typeof changePluginSettings>[1], body: Record<string, unknown>) =>
    apply(await changePluginSettings(requestWithStepUp, route, body, workspaceId));

  const chooseFile = async (file: File) => {
    if (file.size > PLUGIN_UPLOAD_MAX_BYTES) {
      setUpload({
        open: true,
        step: {
          kind: 'invalid',
          fileName: file.name,
          reason: t('domain.ui.theArchiveIsLargerThan6MB', 'The archive is larger than 6 MB.'),
        },
      });
      return;
    }
    archive.current = file;
    setUpload({ open: true, step: { kind: 'reading', fileName: file.name } });
    const result = await previewPluginUpload(requestWithStepUp, file);
    setUpload({
      open: true,
      step:
        'error' in result
          ? { kind: 'invalid', fileName: file.name, reason: result.error }
          : {
              kind: 'preview',
              fileName: file.name,
              plugin: result.value.plugin,
              destination: result.value.destination,
              selected: selected === STANDALONE_TAB ? [] : [selected],
              newDomain: '',
            },
    });
  };

  const editPreview = (edit: (step: Extract<UploadPluginStep, { kind: 'preview' }>) => UploadPluginStep) =>
    setUpload((current) => (current.step.kind === 'preview' ? { ...current, step: edit(current.step) } : current));

  const installUpload = async () => {
    const { step } = upload;
    const file = archive.current;
    if (step.kind !== 'preview' || !file || step.newDomainError || step.submitting) return;
    editPreview((current) => ({ ...current, submitting: true }));
    const newDomain = step.newDomain.trim() || undefined;
    const result = await installPluginUpload(requestWithStepUp, file, step.selected, newDomain);
    if ('error' in result) {
      setUpload({ open: true, step: { kind: 'invalid', fileName: step.fileName, reason: result.error } });
      return;
    }
    apply(result);
    archive.current = undefined;
    setUpload({ open: false, step: { kind: 'choose' } });
    setSelected(step.selected[0] ?? newDomain ?? STANDALONE_TAB);
  };

  const createDomain = async () => {
    if (!creating) return;
    const name = creating.name.trim();
    const result = await changePluginSettings(
      requestWithStepUp,
      'createDomain',
      { name, ...(creating.description.trim() ? { description: creating.description.trim() } : {}) },
      workspaceId,
    );
    if ('error' in result) {
      setCreating({ ...creating, error: result.error });
      return;
    }
    apply(result);
    setCreating(undefined);
    setSelected(name);
  };

  const addingDomain = adding?.domain ?? '';

  return (
    <>
      <View
        status={status}
        domains={view.domains}
        plugins={view.plugins}
        selected={selected}
        notice={notice}
        onSelect={setSelected}
        onRetry={() => {
          setStatus({ kind: 'loading' });
          void load();
        }}
        {...(workspaceId === undefined
          ? {
              onUpload: () => {
                archive.current = undefined;
                setUpload({ open: true, step: { kind: 'choose' } });
              },
            }
          : {})}
        onNewDomain={() => setCreating({ name: '', description: '' })}
        onToggle={(plugin, enabled) => void change('toggle', { plugin, enabled })}
        onAddPlugins={(domain) => setAdding({ domain, selected: [] })}
        onRemoveFromDomain={(plugin, domain) => void change('removeFromDomain', { domain, plugin })}
        onDeletePlugin={(plugin) => {
          if (
            window.confirm(
              t(
                'domain.ui.deletePoRemovesItsFolderFromPoPlugins',
                'Delete {plugin}? Po removes its folder from ~/.po/plugins.',
                { plugin },
              ),
            )
          ) {
            void change('deletePlugin', { plugin });
          }
        }}
        onDeleteDomain={(domain) => {
          if (
            !window.confirm(
              t(
                'domain.ui.deleteTheDomainItsPluginsStayInstalled',
                'Delete the domain {domain}? Its plugins stay installed.',
                { domain },
              ),
            )
          )
            return;
          void change('deleteDomain', { name: domain }).then((done) => {
            if (done) setSelected(STANDALONE_TAB);
          });
        }}
      />
      <AddPluginsDialog
        open={adding !== undefined}
        domain={addingDomain}
        candidates={view.plugins.filter((plugin) => !plugin.domains.includes(addingDomain))}
        selected={adding?.selected ?? []}
        onOpenChange={(open) => {
          if (!open) setAdding(undefined);
        }}
        onToggle={(plugin, checked) =>
          setAdding((current) =>
            current
              ? {
                  ...current,
                  selected: checked
                    ? [...current.selected, plugin]
                    : current.selected.filter((name) => name !== plugin),
                }
              : current,
          )
        }
        onSubmit={() => {
          if (!adding || adding.selected.length === 0) return;
          void change('addToDomain', { domain: adding.domain, plugins: adding.selected }).then((done) => {
            if (done) setAdding(undefined);
          });
        }}
      />
      <NewDomainDialog
        open={creating !== undefined}
        name={creating?.name ?? ''}
        description={creating?.description ?? ''}
        nameError={creating ? (creating.error ?? domainNameProblem(creating.name, view, t)) : undefined}
        onOpenChange={(open) => {
          if (!open) setCreating(undefined);
        }}
        onNameChange={(name) => setCreating((current) => (current ? { ...current, name, error: undefined } : current))}
        onDescriptionChange={(description) =>
          setCreating((current) => (current ? { ...current, description } : current))
        }
        onSubmit={() => void createDomain()}
      />
      <UploadPluginDialog
        open={upload.open}
        step={upload.step}
        domains={view.domains}
        onOpenChange={(open) => {
          if (!open) setUpload({ open: false, step: { kind: 'choose' } });
        }}
        onFile={(file) => void chooseFile(file)}
        onToggleDomain={(domain, checked) =>
          editPreview((step) => ({
            ...step,
            selected: checked ? [...step.selected, domain] : step.selected.filter((name) => name !== domain),
          }))
        }
        onNewDomainChange={(value) =>
          editPreview((step) => {
            const newDomainError = domainNameProblem(value, view, t);
            return {
              ...step,
              newDomain: value,
              ...(newDomainError ? { newDomainError } : { newDomainError: undefined }),
            };
          })
        }
        onChooseAgain={() => setUpload({ open: true, step: { kind: 'choose' } })}
        onSubmit={() => void installUpload()}
      />
    </>
  );
}
