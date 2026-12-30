import {
  Button,
  Panel,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@agimon-ai/po-web-components';
import { Duration, Effect } from 'effect';
import { useState } from 'react';

import { StoryFrame, storyTheme } from '../../components/Story.fixture.tsx';
import { storyTemplate } from '../../components/Template.fixture.tsx';
import { installHostWebPlugins } from '../../lib/pluginRegistry.ts';
import { seedSettingsStory } from './settings.fixture.ts';
import { TemplateSettings } from './TemplateSettings.tsx';

const meta = { title: 'Web/TemplateSettings', component: TemplateSettings, tags: ['style-system'] };
export default meta;

// The grids answer their section's width (a container query), so the frame needs a definite one.
export const Playground = {
  render: () => {
    seedSettingsStory();
    return (
      <StoryFrame className="mx-auto min-h-screen w-screen max-w-3xl bg-po-bg p-6">
        <TemplateSettings />
      </StoryFrame>
    );
  },
};

/** Stand-in miniatures; the real ones live in each template package's own Layout preview story. */
function RailPreview() {
  return (
    <div className="flex size-full">
      <div className="w-1/4 border-r border-po-border-soft bg-po-rail" />
      <div className="flex flex-1 flex-col justify-end p-2">
        <span className="h-3 w-full rounded-sm border border-po-border-soft bg-po-panel" />
      </div>
    </div>
  );
}
function ColumnPreview() {
  return (
    <div className="mx-auto flex size-full w-3/5 flex-col justify-end py-2">
      <span className="h-3 w-full rounded-sm border border-po-border-soft bg-po-panel" />
    </div>
  );
}

/** Two layouts with a miniature and one without, which keeps the text-only card. */
export const WithPreviews = {
  render: () => {
    seedSettingsStory();
    installHostWebPlugins([
      {
        id: storyTemplate.id,
        host: { templates: (storyTemplate.templates ?? []).map((t) => ({ ...t, preview: RailPreview })) },
      },
      {
        id: 'story-column',
        host: {
          templates: [
            {
              id: 'story-column',
              label: 'Column',
              description: 'One centred conversation.',
              contractVersion: 3,
              app: () => null,
              preview: ColumnPreview,
            },
          ],
        },
      },
      {
        id: 'story-plain',
        host: {
          templates: [
            {
              id: 'story-plain',
              label: 'Plain',
              description: 'No preview supplied.',
              contractVersion: 3,
              app: () => null,
            },
          ],
        },
      },
    ]);
    return (
      <StoryFrame className="mx-auto min-h-screen w-screen max-w-3xl bg-po-bg p-6">
        <TemplateSettings />
      </StoryFrame>
    );
  },
};

/** A layout with platform provenance copy, such as a computer-only layout whose phone falls back to another. */
export const WithPlatformNote = {
  render: () => {
    seedSettingsStory();
    installHostWebPlugins([
      {
        id: 'story-computer',
        host: {
          templates: [
            {
              id: 'story-computer',
              label: 'Computer',
              description: 'Floating windows for a large screen.',
              platformNote: 'Computer is for computers. Your phone uses Elegant.',
              contractVersion: 3,
              app: () => null,
              preview: RailPreview,
            },
          ],
        },
      },
    ]);
    return (
      <StoryFrame className="mx-auto min-h-screen w-screen max-w-3xl bg-po-bg p-6">
        <TemplateSettings />
      </StoryFrame>
    );
  },
};

const launch = 'sample-site (Studio Mac · /workspace/sample-site)';
const travel = 'sample-site (Travel Mac · /workspace/sample-site)';
const lab = 'sample-site (Lab · /workspace/sample-site)';
const hostDefault = 'Studio Mac default';
const targets = [hostDefault, launch, travel, lab];
const layouts = ['Elegant', 'Desktop', '3D Studio'];
type Scenario = 'independent' | 'duplicates' | 'dirty' | 'conflict' | 'failed' | 'offline';
function LayoutPicker({ scenario }: { scenario: Scenario }) {
  const initial = scenario === 'duplicates' ? launch : scenario === 'offline' ? lab : travel;
  const [target, setTarget] = useState(initial);
  const [saved, setSaved] = useState<Record<string, string>>({ [launch]: 'Elegant', [travel]: 'Desktop' });
  const [draft, setDraft] = useState(
    scenario === 'duplicates' ? 'Elegant' : scenario === 'offline' ? 'Desktop' : '3D Studio',
  );
  const [pending, setPending] = useState(scenario === 'dirty' || scenario === 'failed' ? launch : '');
  const [error, setError] = useState(scenario === 'failed' ? 'failed' : scenario === 'conflict' ? 'conflict' : '');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const offline = target === lab && scenario === 'offline';
  const resolve = (values: Record<string, string>, key: string) =>
    values[key] || (key === launch && values[hostDefault]) || 'Desktop';
  const dirty = draft !== resolve(saved, target);
  function select(next: string, values = saved) {
    setTarget(next);
    setDraft(resolve(values, next));
    setPending('');
    setError('');
  }
  function change(next: string) {
    setMessage('');
    if (dirty) setPending(next);
    else select(next);
  }
  async function save(value: string, next = '') {
    setBusy(true);
    setMessage('');
    await Effect.runPromise(Effect.sleep(Duration.millis(450)));
    setBusy(false);
    if (error === 'conflict' || (scenario === 'failed' && next)) {
      setError(error === 'conflict' ? 'conflict' : 'failed');
      return;
    }
    const values = { ...saved, [target]: value };
    setSaved(values);
    select(next || target, values);
    const active = resolve(values, launch);
    setMessage(
      target === launch || (target === hostDefault && !saved[launch])
        ? 'Configuration reloaded. This window now uses ' + active + '.'
        : 'Saved for ' + target + '. This window stays on ' + active + ' because it launched from ' + launch + '.',
    );
  }
  function reload() {
    const values = error === 'conflict' ? { ...saved, [target]: 'Elegant' } : saved;
    setSaved(values);
    select(target, values);
    setMessage('Configuration reloaded.');
  }
  return (
    <div className="grid min-w-0 gap-4">
      <h1 className="text-xl font-semibold text-po-hi">Appearance / Layout</h1>
      <Panel className="grid gap-1 p-4">
        <strong className="text-po-hi">This window uses {resolve(saved, launch)}</strong>
        <p>Launched from {launch}</p>
      </Panel>
      <label className="grid min-w-0 gap-2">
        Save target
        <Select disabled={busy || !!pending} value={target} onValueChange={change}>
          <SelectTrigger
            aria-label="Save target"
            className="min-h-11 w-full rounded-lg border border-po-border-soft bg-po-panel px-3 disabled:opacity-100"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {targets.map((t) => (
              <SelectItem key={t} value={t}>
                {t}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      {scenario === 'duplicates' && (
        <p className="text-po-dim">
          Also on {travel} and {lab}.
        </p>
      )}
      {offline && (
        <p>
          Lab is offline. This configuration is read-only.{' '}
          <a
            className="inline-flex min-h-11 items-center underline"
            href="https://lab.example.com/settings/appearance"
            target="_blank"
            rel="noreferrer"
          >
            Open on Lab
          </a>
        </p>
      )}
      <div role="radiogroup" aria-label="Layout" className="grid gap-3 sm:grid-cols-3">
        {layouts.map((layout) => (
          <Button
            size="card"
            variant="outline"
            type="button"
            role="radio"
            aria-checked={layout === draft}
            disabled={offline || busy || !!pending}
            key={layout}
            className="grid min-h-11 content-start justify-stretch gap-2 rounded-lg border border-po-border bg-po-panel p-3 text-left font-normal text-po-text disabled:opacity-100 aria-checked:border-po-green"
            onClick={() => {
              setDraft(layout);
              setMessage('');
            }}
          >
            <span className="block aspect-video overflow-hidden rounded border border-po-border-soft bg-po-bg">
              {layout === 'Elegant' ? (
                <ColumnPreview />
              ) : layout === 'Desktop' ? (
                <RailPreview />
              ) : (
                <div className="grid size-full grid-cols-3 items-center gap-2 bg-po-rail px-3">
                  {layouts.map((id) => (
                    <span key={id} className="h-1/3 rounded border border-po-border bg-po-panel" />
                  ))}
                </div>
              )}
            </span>
            <strong>
              {layout}
              {layout === draft ? ' · Selected' : ''}
            </strong>
            {layout === '3D Studio' && (
              <span className="text-sm text-po-dim">
                3D Studio is available in the browser. Your phone app keeps its current layout.
              </span>
            )}
          </Button>
        ))}
      </div>
      {error && (
        <p role="alert" className="text-po-red">
          {error === 'failed'
            ? 'Save failed. Your draft is still here.'
            : 'Configuration changed on this host. Reload configuration to discard your draft and see the latest version.'}
        </p>
      )}
      {pending ? (
        <Panel className="grid gap-3 p-4">
          <p>Save changes before switching to {pending}?</p>
          <div className="flex flex-wrap gap-2">
            <Button
              className="min-h-11"
              disabled={busy || error === 'conflict'}
              onClick={() => void save(draft, pending)}
            >
              Save &amp; switch
            </Button>
            <Button className="min-h-11" variant="outline" disabled={busy} onClick={() => select(pending)}>
              Discard &amp; switch
            </Button>
            <Button className="min-h-11" variant="ghost" disabled={busy} onClick={() => setPending('')}>
              Cancel
            </Button>
          </div>
        </Panel>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button
            className="min-h-11"
            disabled={offline || busy || error === 'conflict' || !dirty}
            onClick={() => void save(draft)}
          >
            Set as default
          </Button>
          <Button
            className="min-h-11"
            variant="outline"
            disabled={offline || busy || error === 'conflict' || !saved[target]}
            onClick={() => void save('')}
          >
            {target === hostDefault ? 'Use automatic fallback' : 'Inherit host default'}
          </Button>
        </div>
      )}
      {!pending && (
        <Button className="min-h-11 justify-self-start" variant="ghost" disabled={offline || busy} onClick={reload}>
          Reload configuration
        </Button>
      )}
      <p role="status">{busy ? 'Saving...' : message}</p>
    </div>
  );
}
function picker(scenario: Scenario, scheme: 'light' | 'dark') {
  return (
    <main
      data-theme={scheme}
      style={storyTheme(scheme)}
      className="mx-auto min-h-screen w-screen max-w-3xl bg-po-bg p-6 text-base text-po-text"
    >
      <LayoutPicker scenario={scenario} />
    </main>
  );
}
export const LaunchOriginIndependent = {
  tags: ['style-system', 'mockup'],
  render: () => picker('independent', 'light'),
};
export const LaunchOriginIndependentDark = {
  tags: ['style-system', 'mockup'],
  render: () => picker('independent', 'dark'),
};
export const DuplicateRootsMultiHost = {
  tags: ['style-system', 'mockup'],
  render: () => picker('duplicates', 'light'),
};
export const DuplicateRootsMultiHostDark = {
  tags: ['style-system', 'mockup'],
  render: () => picker('duplicates', 'dark'),
};
export const DirtyDraftSwitchGuard = { tags: ['style-system', 'mockup'], render: () => picker('dirty', 'light') };
export const DirtyDraftSwitchGuardDark = { tags: ['style-system', 'mockup'], render: () => picker('dirty', 'dark') };
export const StaleHashConflict = { tags: ['style-system', 'mockup'], render: () => picker('conflict', 'light') };
export const StaleHashConflictDark = { tags: ['style-system', 'mockup'], render: () => picker('conflict', 'dark') };
export const SaveAndSwitchFailurePreservesDraft = {
  tags: ['style-system', 'mockup'],
  render: () => picker('failed', 'light'),
};
export const SaveAndSwitchFailurePreservesDraftDark = {
  tags: ['style-system', 'mockup'],
  render: () => picker('failed', 'dark'),
};
export const OfflineForeignHostReadOnly = {
  tags: ['style-system', 'mockup'],
  render: () => picker('offline', 'light'),
};
export const OfflineForeignHostReadOnlyDark = {
  tags: ['style-system', 'mockup'],
  render: () => picker('offline', 'dark'),
};

export const Compatibility = {
  render: () => {
    seedSettingsStory();
    installHostWebPlugins([
      { id: storyTemplate.id, host: { templates: storyTemplate.templates } },
      {
        id: 'story-outback',
        host: {
          templates: [
            {
              id: 'story-outback',
              label: 'Outback',
              description: 'Meet your assistants around a campfire in a full-screen 3D landscape.',
              contractVersion: 3,
              graphics: 'webgl2-v1',
              app: () => null,
            },
          ],
        },
      },
    ]);
    return (
      <StoryFrame className="mx-auto min-h-screen w-screen max-w-3xl bg-po-bg p-6">
        <TemplateSettings />
      </StoryFrame>
    );
  },
};
