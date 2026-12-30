import { registerLocaleCatalog, resetLocaleForTests, setLocale, t } from '@agimon-ai/po-core/web';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';

afterEach(resetLocaleForTests);

import { authorMarkdownFormats } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorMarkdownText';
import {
  anchorLabel,
  documentName,
  progressLabel,
  requestInstruction,
  statusLabels,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorRequestPresentation';
import type {
  AuthorNativeAnchor,
  AuthorRegionDraft,
  AuthorRequestRecord,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorViewportTypes';
import { AuthorRequestLog } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/AuthorRequestLog';
const rect = { x: 0, y: 0, width: 1, height: 1 };
const region: AuthorRegionDraft = {
  id: 'r',
  documentPath: 'doc',
  revision: 0,
  comment: 'Edit',
  anchor: { kind: 'text-range', startOffset: 0, endOffset: 1, startLine: 1, endLine: 1 },
  viewport: { width: 1, height: 1 },
  createdAt: 1,
};
const request: AuthorRequestRecord = {
  id: 'q',
  documentPath: 'doc',
  revision: 0,
  requestText: 'Instruction',
  regions: [region],
  status: 'REQUESTED',
  createdAt: 1,
  updatedAt: 1,
};
const render = (...requests: AuthorRequestRecord[]) =>
  renderToStaticMarkup(createElement(AuthorRequestLog, { requests }));
describe('Author request presentation boundaries', () => {
  it('uses the supplied host translator for formats, statuses, anchors and progress', () => {
    const translate = (key: string) => `host:${key}`;
    expect(authorMarkdownFormats(translate).map(({ label }) => label)).toEqual([
      'host:author.ui.bold',
      'host:author.ui.heading',
      'host:author.ui.link',
      'host:author.ui.list',
    ]);
    expect(statusLabels(translate).REQUESTED).toBe('host:author.ui.requestQueued');
    expect(anchorLabel(region.anchor, translate)).toBe('host:author.ui.line');
    expect(progressLabel(request, translate)).toBe('host:author.ui.annotationsQueuedOne');
  });
  it('translates display labels without changing source names, instructions or anchors', () => {
    const before = JSON.stringify(region.anchor);
    registerLocaleCatalog('zh-CN', {
      'author.ui.requestQueued': '请求已排队',
      'author.ui.line': '第 {line} 行',
    });
    setLocale('zh-CN');
    expect(statusLabels(t).REQUESTED).toBe('请求已排队');
    expect(anchorLabel(region.anchor, t)).toBe('第 1 行');
    expect(documentName('notes/Personal.md')).toBe('Personal.md');
    expect(requestInstruction('Keep this verbatim.')).toBe('Keep this verbatim.');
    expect(JSON.stringify(region.anchor)).toBe(before);
  });
  it('shares DOM-free status and instruction presentation without changing web semantics', () => {
    expect(Object.values(statusLabels(t))).toEqual([
      'Request queued',
      'Agent working',
      'Change ready',
      'Request completed',
      'Request failed',
      'Request cancelled',
      'Sent, not tracked',
    ]);
    expect(
      requestInstruction(
        'Please address the attached feedback. Request ID: capture-1 Change this Referenced context "capture": {}',
      ),
    ).toBe('Change this');
    expect(documentName('docs\\\\spec.md')).toBe('spec.md');
    expect(
      progressLabel(
        {
          ...request,
          status: 'CHANGING',
          currentOperation: 'Agent is working on this request',
          pendingRegions: [region],
        },
        t,
      ),
    ).toBe('Processing request');
    expect(
      progressLabel({ ...request, status: 'CHANGING', currentOperation: 'Replacing text', pendingRegions: [] }, t),
    ).toBe('1 of 1 annotations applied');
  });
  it.each<[AuthorNativeAnchor, string]>([
    [{ kind: 'image-point', point: { x: 0, y: 0 }, naturalWidth: 1, naturalHeight: 1 }, 'Image point'],
    [{ kind: 'pdf-page-point', point: { x: 0, y: 0 }, page: 2 }, 'Page 2 point'],
    [{ kind: 'video-time-point', point: { x: 0, y: 0 }, timeSeconds: 65 }, 'Video 1:05 point'],
    [{ kind: 'html-point', point: { x: 0, y: 0 } }, 'Page point'],
    [{ kind: 'html-rect', rect, element: { selector: 'h1', tag: 'h1' } }, 'Page · h1'],
  ])('shares point anchor presentation %j', (anchor, label) => expect(anchorLabel(anchor, t)).toBe(label));
  it('renders the empty state', () => {
    expect(render()).not.toContain('</h3>');
    expect(render()).toContain('No requests or changes yet.');
  });
  it.each([
    ['REQUESTED', '1 annotation queued'],
    ['CHANGING', '1 annotation queued'],
    ['CHANGED', 'Changes applied'],
    ['COMPLETE', 'Agent finished processing this request'],
    ['FAILED', 'Stopped with an error'],
    ['CANCELLED', 'Stopped before completion'],
    ['UNTRACKED', 'see its session for the outcome'],
  ] as const)('describes %s progress', (status, text) => expect(render({ ...request, status })).toContain(text));
  it.each<[AuthorNativeAnchor, string]>([
    [{ kind: 'text-range', startOffset: 0, endOffset: 1, startLine: 1, endLine: 1 }, 'Line 1'],
    [{ kind: 'text-range', startOffset: 0, endOffset: 1, startLine: 1, endLine: 2 }, 'Lines 1–2'],
    [{ kind: 'cell', fragmentId: 'f', location: 'A1', sheet: 'Sheet1' }, 'Sheet1 · A1'],
    [{ kind: 'cell', fragmentId: 'f', location: 'A1' }, 'A1'],
    [{ kind: 'slide-element', fragmentId: 'f', slide: 2, location: 'title' }, 'Slide 2 · title'],
    [{ kind: 'image-rect', rect, naturalWidth: 1, naturalHeight: 1 }, 'Image region'],
    [{ kind: 'pdf-page-rect', rect, page: 3 }, 'Page 3'],
    [{ kind: 'video-time-rect', rect, timeSeconds: 65.5 }, 'Video 1:05'],
  ])('labels native anchor %j', (anchor, label) =>
    expect(render({ ...request, regions: [{ ...region, anchor }] })).toContain(label),
  );
  it('shows errors and either side of a preview independently', () => {
    const before = render({ ...request, status: 'FAILED', before: 'original', error: 'Conflict', requestText: '' });
    expect(before).toContain('before: original');
    expect(before).not.toContain('after:');
    expect(before).toContain('Conflict');
    expect(before).toContain('No additional instruction.');
    const after = render({ ...request, after: 'replacement', currentOperation: 'Saving', documentPath: '/' });
    expect(after).toContain('after: replacement');
    expect(after).not.toContain('before:');
    expect(after).toContain('Saving');
  });
  it('shows multiple queued regions and strips context metadata from instructions', () => {
    const markup = render({
      ...request,
      regions: [region, { ...region, id: 'two', quote: 'text' }],
      requestText: 'Change it Referenced context "hidden"',
    });
    expect(markup).toContain('2 annotations queued');
    expect(markup).toContain('Change it');
    expect(markup).not.toContain('Referenced context');
    expect(markup).toContain('“text”');
  });
  it('does not print raw capture JSON when context is the whole request', () => {
    const markup = render({ ...request, requestText: 'Referenced context "capture": {"captureId":"hidden"}' });
    expect(markup).not.toContain('captureId');
    expect(markup).toContain('No additional instruction.');
  });
  it('describes agent processing without claiming regions were edited or saved', () => {
    const markup = render({
      ...request,
      status: 'CHANGING',
      currentOperation: 'Agent is working on this request',
      pendingRegions: [region],
    });
    expect(markup).toContain('Agent is working on this request');
    expect(markup).toContain('Processing request');
    expect(markup).not.toContain('regions applied');
    const completed = render({ ...request, status: 'COMPLETE' });
    expect(completed).toContain('Agent finished processing this request');
    expect(completed).not.toContain('Saved');
    expect(completed).not.toContain('Change saved');
  });
});
