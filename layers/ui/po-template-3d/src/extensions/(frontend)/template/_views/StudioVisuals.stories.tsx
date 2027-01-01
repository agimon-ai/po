/// <reference types="./StudioVisuals.fixture.d.ts" />
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Button, Input } from '@agimon-ai/po-web-components';
import { useEffect, useId, useReducer, useState } from 'react';

import bushnight from '../_assets/bushnight.webp?url';
import gumlight from '../_assets/gumlight.webp?url';
import kira from '../_assets/kira.webp?url';
import moth from '../_assets/moth.webp?url';
import po from '../_assets/po.webp?url';
import tuck from '../_assets/tuck.webp?url';
import vex from '../_assets/vex.webp?url';
import { personalState, updatePersonal, type VisualBinding } from '../_domain/visuals';
import { destinations, HandoffFixture } from './StudioVisualsHandoff.fixture';

const reference = 'artifact:generated-images/studio-123456abcdef.png';
const broken = 'artifact:generated-images/damaged-123456abcdef.png';
const portraits = { Po: po, Moth: moth, Kira: kira, Tuck: tuck, Vex: vex };
const errors = {
  invalid: 'Choose a promoted PNG reference from generated-images.',
  unavailable: 'Source unavailable. Choose another session or use the bundled art.',
  decode: 'This PNG could not be decoded. Your current art is unchanged.',
};

// Encode a real PNG from the approved art locally. The same logical path in
// two sessions deliberately resolves to different images.
async function decodePng(url: string, damaged: boolean) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.getContext('2d')!.drawImage(image, 0, 0);
  const png = damaged ? 'data:image/png;base64,AAAA' : canvas.toDataURL('image/png');
  image.src = png;
  await image.decode();
  return {
    assetId: png,
    width: image.naturalWidth,
    height: image.naturalHeight,
    bytes: atob(png.split(',')[1]!).length,
  };
}

type Scenario = 'start' | 'portrait' | 'preview' | 'invalid' | 'pending' | 'timeout';
function Visuals({ dark = false, scenario = 'start' }: { dark?: boolean; scenario?: Scenario }) {
  const pathId = useId();
  const theme = dark ? 'po-nord-dark' : 'po-one-light';
  const art = { Scenery: dark ? bushnight : gumlight, ...portraits };
  const [target, setTarget] = useState<keyof typeof art>(scenario === 'portrait' ? 'Kira' : 'Scenery');
  const [source, setSource] = useState('design');
  const [path, setPath] = useState(scenario === 'invalid' ? 'studio.png' : reference);
  const binding: VisualBinding = {
    targetKind: target === 'Scenery' ? 'scenery' : 'assistant',
    targetId: target,
    hostId: 'host',
    qualifiedWorkspaceId: 'host/atlas',
    sourceSessionId: source,
    assetPath: path,
    boundAt: 1,
  };
  const [state, dispatch] = useReducer(
    (current: ReturnType<typeof personalState>, action: Parameters<typeof updatePersonal>[1]) =>
      updatePersonal(current, action).state,
    null,
    () => {
      const initial = personalState({ status: 'local-only', authGeneration: 1 });
      return ['preview', 'portrait', 'invalid'].includes(scenario)
        ? updatePersonal(initial, { type: 'select', binding }).state
        : initial;
    },
  );
  const { candidate, preview, error, generation } = state;
  const [applied, setApplied] = useState<Record<string, string>>({});
  const current = state.bindings.find((item) => item.targetId === target);
  const alternate = target === 'Scenery' ? (dark ? gumlight : bushnight) : target === 'Moth' ? vex : moth;
  const fixtureUrl = source === 'design' ? alternate : art[target];
  useEffect(() => {
    if (!candidate) return;
    if (source === 'deleted' || (candidate.assetPath !== reference && candidate.assetPath !== broken)) {
      dispatch({ type: 'failed', generation, error: 'unavailable' });
      return;
    }
    void decodePng(fixtureUrl, candidate.assetPath === broken).then(
      (result) => dispatch({ type: 'decoded', generation, preview: result }),
      () => dispatch({ type: 'failed', generation, error: 'decode' }),
    );
  }, [candidate, fixtureUrl, generation, source]);
  function select(nextSource: string, nextPath: string) {
    setSource(nextSource);
    setPath(nextPath);
    dispatch({ type: 'select', binding: { ...binding, sourceSessionId: nextSource, assetPath: nextPath } });
  }
  function changeTarget(value: string) {
    const next = (Object.keys(art) as (keyof typeof art)[]).find((key) => key === value);
    if (!next) return;
    setTarget(next);
    dispatch({
      type: 'select',
      binding: { ...binding, targetId: next, targetKind: next === 'Scenery' ? 'scenery' : 'assistant' },
    });
  }
  const prompt =
    target === 'Scenery'
      ? 'Create a wide Australian outback panorama with gum trees, warm sunlight and no text.'
      : 'Create a square portrait of ' + target + ' in soft studio light with a transparent background.';
  return (
    <main
      style={themeCssVariables(builtinTheme(theme)!)}
      data-theme={theme}
      className="min-h-screen bg-po-bg p-4 font-sans text-sm text-po-hi"
    >
      <div className="mx-auto grid max-w-5xl gap-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p>Atlas / {dark ? 'Bushnight' : 'Gumlight'}</p>
            <h1 className="text-2xl font-semibold">Outback visuals</h1>
          </div>
          <label className="flex items-center gap-2">
            Customize
            <select
              className="min-h-11 rounded-md border border-po-border bg-po-panel px-2"
              value={target}
              onChange={(event) => changeTarget(event.target.value)}
            >
              <option>Scenery</option>
              <optgroup label="Assistant portrait">
                {Object.keys(portraits).map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </optgroup>
            </select>
          </label>
        </header>
        <div className="grid gap-6 md:grid-cols-2">
          <div className="grid min-w-0 content-start gap-4">
            <figure>
              <img
                className="h-48 w-full rounded-lg bg-po-panel object-contain"
                alt={'Current ' + target}
                src={current ? applied[target] : art[target]}
              />
              <figcaption className="mt-2" aria-live="polite">
                {target} ·{' '}
                {current
                  ? 'Applied from ' + destinations.find((item) => item.sessionId === current.sourceSessionId)?.name
                  : 'Bundled art'}
              </figcaption>
            </figure>
            <HandoffFixture
              key={target}
              initial={scenario === 'timeout' || scenario === 'pending' ? scenario : 'idle'}
              prompt={prompt}
              onReturn={(id) => select(id, reference)}
            />
          </div>
          <section className="grid min-w-0 content-start gap-3 rounded-xl bg-po-panel p-4">
            <h2 className="text-lg font-semibold">2. Preview a promoted PNG</h2>
            <label className="grid gap-1">
              Source session
              <select
                className="min-h-11 rounded-md border border-po-border bg-po-deep px-2"
                value={source}
                onChange={(event) => select(event.target.value, path)}
              >
                {destinations.map((item) => (
                  <option key={item.sessionId} value={item.sessionId}>
                    {item.name}
                  </option>
                ))}
                <option value="deleted">Deleted session</option>
              </select>
            </label>
            <label htmlFor={pathId} className="grid min-w-0 gap-1">
              Promoted PNG reference
              <Input
                id={pathId}
                className="min-h-11 text-po-hi aria-invalid:text-po-hi"
                value={path}
                aria-invalid={error === 'invalid'}
                onChange={(event) => select(source, event.target.value)}
              />
            </label>
            <div className="flex flex-wrap gap-2">
              <Button className="min-h-11 text-po-hi" onClick={() => select(source, reference)}>
                Preview studio.png
              </Button>
              <Button variant="ghost" className="min-h-11 text-po-hi" onClick={() => select(source, broken)}>
                Try damaged.png
              </Button>
            </div>
            <div aria-live="polite">
              {error ? (
                errors[error]
              ) : preview ? (
                <figure>
                  <img
                    className="h-48 w-full rounded-lg bg-po-deep object-contain"
                    alt={'Preview for ' + target}
                    src={preview.assetId}
                  />
                  <figcaption className="mt-2">
                    {preview.width} × {preview.height} · {preview.bytes.toLocaleString('en-US')} bytes
                  </figcaption>
                </figure>
              ) : candidate ? (
                'Decoding PNG…'
              ) : (
                'Preview an image before applying it.'
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="primary"
                disabled={!preview}
                className="min-h-11"
                onClick={() => {
                  if (preview) {
                    setApplied({ ...applied, [target]: preview.assetId });
                    dispatch({ type: 'apply' });
                  }
                }}
              >
                Apply to Atlas
              </Button>
              <Button
                className="min-h-11 text-po-hi"
                disabled={!current}
                onClick={() => {
                  setApplied({ ...applied, [target]: '' });
                  dispatch({ type: 'reset', binding });
                }}
              >
                Reset to bundled art (Undo)
              </Button>
            </div>
          </section>
        </div>
      </div>
    </main>
  );
}
export const meta = {
  title: 'Templates/3D Studio/StudioVisuals',
  component: Visuals,
  tags: ['style-system', 'mockup'],
};
export default meta;
export const Playground = { render: () => <Visuals scenario="start" /> };
export const PlaygroundDark = { render: () => <Visuals dark scenario="start" /> };
export const SceneryVsAssistantBinding = { render: () => <Visuals scenario="portrait" /> };
export const SceneryVsAssistantBindingDark = { render: () => <Visuals dark scenario="portrait" /> };
export const PromotedPngSelectionAndPreview = { render: () => <Visuals scenario="preview" /> };
export const PromotedPngSelectionAndPreviewDark = { render: () => <Visuals dark scenario="preview" /> };
export const InvalidRefAndDecodeFailure = { render: () => <Visuals scenario="invalid" /> };
export const InvalidRefAndDecodeFailureDark = { render: () => <Visuals dark scenario="invalid" /> };
export const PromptHandoffNavigatesThenAppends = { render: () => <Visuals scenario="pending" /> };
export const PromptHandoffNavigatesThenAppendsDark = { render: () => <Visuals dark scenario="pending" /> };
export const HandoffTimeoutRefusal = { render: () => <Visuals scenario="timeout" /> };
export const HandoffTimeoutRefusalDark = { render: () => <Visuals dark scenario="timeout" /> };
