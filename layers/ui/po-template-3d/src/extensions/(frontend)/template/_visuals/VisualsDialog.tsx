import { Button, Input } from '@agimon-ai/po-web-components';
import { sessionsStore, themeStore } from '@agimon-ai/po-web-dashboard';
import { useStore } from '@tanstack/react-store';
import { useId, useLayoutEffect, useRef, useState } from 'react';

import { validBinding, type VisualBinding } from '../_domain/visuals';
import { bundledPortrait, bundledScenery } from '../_scene/roomArt';
import type { Result } from './assets';
import type { Choice } from './handoff';

interface Props {
  workspaceName: string;
  workspaceId: string;
  hostId: string;
  options: Choice[];
  current: VisualBinding[];
  candidate: VisualBinding | null;
  setCandidate: (binding: VisualBinding | null) => void;
  change: (binding: VisualBinding, apply: boolean) => void;
  start: (choice: Choice, prompt: string) => void;
  close: () => void;
  results: ReadonlyMap<VisualBinding, Result>;
  last: string | undefined;
  unavailable: boolean;
}
const errors = {
  invalid: 'Choose a promoted PNG reference from generated-images.',
  unavailable: 'Source unavailable. Choose another session or use the bundled art.',
  decode: 'This PNG could not be decoded. Your current art is unchanged.',
};
export function StudioVisuals({
  workspaceId,
  workspaceName,
  hostId,
  options,
  current,
  candidate,
  setCandidate,
  change,
  start,
  close,
  results,
  last,
  unavailable,
}: Props) {
  const pathId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);
  const dark = useStore(themeStore, (state) => state.name.includes('dark'));
  const [target, setTarget] = useState('');
  const [destination, setDestination] = useState('');
  const [source, setSource] = useState(
    options.find((item) => item.sessionId === last)?.sessionId ?? options[0]?.sessionId ?? '',
  );
  const choice = options.find((item) => item.sessionId === destination) ?? options[0];
  const assistant = options.find((item) => item.sessionId === target);
  if (target && !assistant) {
    setTarget('');
  }
  const label = assistant?.name ?? 'Scenery';
  const art = assistant ? bundledPortrait(sessionsStore.state.byId[assistant.sessionId].summary) : bundledScenery(dark);
  const applied = current.find(
    (item) => item.targetKind === (target ? 'assistant' : 'scenery') && item.targetId === (target || workspaceId),
  );
  const result = applied && results.get(applied);
  const image = typeof result === 'object' ? result.image.src : undefined;
  const prompt = target
    ? 'Create a square portrait of ' + label + ' in soft studio light with a transparent background.'
    : 'Create a wide Australian outback panorama with gum trees, warm sunlight and no text.';
  const path = candidate?.assetPath ?? '';
  function select(sourceSessionId: string, assetPath: string) {
    setSource(sourceSessionId);
    setCandidate(
      assetPath
        ? {
            sourceSessionId,
            assetPath,
            hostId,
            qualifiedWorkspaceId: workspaceId,
            targetKind: target ? 'assistant' : 'scenery',
            targetId: target || workspaceId,
            boundAt: Date.now(),
          }
        : null,
    );
  }
  const preview = candidate && candidate.targetId === (target || workspaceId) && results.get(candidate);
  const error = !candidate
    ? null
    : !options.some((item) => item.sessionId === source)
      ? 'unavailable'
      : !validBinding(candidate)
        ? 'invalid'
        : typeof preview === 'string'
          ? preview
          : null;
  const sessions = options.map((item) => (
    <option key={item.sessionId} value={item.sessionId}>
      {item.name}
    </option>
  ));
  return (
    <dialog
      ref={dialog}
      aria-label="Outback visuals"
      onCancel={close}
      onKeyDown={(event) => {
        if (event.key === 'Escape') event.stopPropagation();
      }}
      className="m-auto w-full max-w-5xl rounded-xl bg-po-bg p-4 text-sm text-po-hi"
    >
      <div className="grid gap-5">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p>
              {workspaceName} / {dark ? 'Bushnight' : 'Gumlight'}
            </p>
            <h1 className="text-2xl font-semibold">Outback visuals</h1>
          </div>
          <label className="flex items-center gap-2">
            Customize
            <select
              className="min-h-11 rounded-md border border-po-border bg-po-panel px-2"
              value={target}
              onChange={(event) => {
                setTarget(event.target.value);
                setCandidate(null);
              }}
            >
              <option value="">Scenery</option>
              <optgroup label="Assistant portrait">{sessions}</optgroup>
            </select>
          </label>
          <Button className="min-h-11 text-po-hi" onClick={close}>
            Close
          </Button>
        </header>
        {unavailable && <output>Source unavailable. Showing bundled art instead.</output>}
        <div className="grid gap-6 md:grid-cols-2">
          <div className="grid min-w-0 content-start gap-4">
            <figure>
              <img
                className="h-48 w-full rounded-lg bg-po-panel object-contain"
                alt={'Current ' + label}
                src={image ?? art}
              />
              <figcaption className="mt-2" aria-live="polite">
                {label} ·{' '}
                {image
                  ? 'Applied from ' + options.find((item) => item.sessionId === applied?.sourceSessionId)?.name
                  : 'Bundled art'}
              </figcaption>
            </figure>
            {typeof result === 'string' && <output>{errors[result]}</output>}
            <section className="grid min-w-0 content-start gap-3">
              <h2 className="text-lg font-semibold">1. Prepare a draft</h2>
              <p>{prompt}</p>
              {choice ? (
                <>
                  <label className="grid gap-1">
                    Destination session
                    <select
                      className="min-h-11 rounded-md border border-po-border bg-po-panel px-2"
                      value={choice.sessionId}
                      onChange={(event) => setDestination(event.target.value)}
                    >
                      {sessions}
                    </select>
                  </label>
                  <Button className="min-h-11 text-po-hi" onClick={() => start(choice, prompt)}>
                    Open {choice.name} &amp; insert draft
                  </Button>
                  <p>Review and send it yourself. Promote the PNG in the conversation, then return here.</p>
                </>
              ) : (
                <p>No writable attached sessions in this workspace.</p>
              )}
            </section>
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
                {!options.some((item) => item.sessionId === source) && <option value={source}>Choose a session</option>}
                {sessions}
              </select>
            </label>
            <label htmlFor={pathId} className="grid min-w-0 gap-1">
              Promoted PNG reference
              <Input
                id={pathId}
                className="min-h-11 text-po-hi aria-invalid:text-po-hi"
                placeholder="artifact:generated-images/…png"
                value={path}
                aria-invalid={error === 'invalid'}
                onChange={(event) => select(source, event.target.value)}
              />
            </label>
            <div aria-live="polite">
              {error ? (
                errors[error]
              ) : preview && typeof preview === 'object' ? (
                <figure>
                  <img
                    className="h-48 w-full rounded-lg bg-po-deep object-contain"
                    alt={'Preview for ' + label}
                    src={preview.image.src}
                  />
                  <figcaption className="mt-2">
                    {preview.image.naturalWidth} × {preview.image.naturalHeight} ·{' '}
                    {preview.bytes.toLocaleString('en-US')} bytes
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
                disabled={!preview || !!error || (!!target && !assistant)}
                className="min-h-11"
                onClick={() => candidate && change(candidate, true)}
              >
                Apply to {workspaceName}
              </Button>
              <Button
                className="min-h-11 text-po-hi"
                disabled={!applied}
                onClick={() => applied && change(applied, false)}
              >
                Reset to bundled art (Undo)
              </Button>
            </div>
          </section>
        </div>
      </div>
    </dialog>
  );
}
