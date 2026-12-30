import { Script, runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

import {
  HTML_INSPECT_LIMITS,
  HTML_INSPECT_PREFIX,
  htmlInspectBridgeScript,
  htmlInspectRequest,
  parseHtmlInspectMessage,
  withHtmlInspectBridge,
} from '../../src/web/services/htmlInspect';

const view = { scrollX: 0, scrollY: 240, width: 800, height: 600 };
const image = 'data:image/png;base64,iVBORw0KGgo=';
const inspected = (fields: Record<string, unknown>) => ({ type: `${HTML_INSPECT_PREFIX}inspected`, view, ...fields });

describe('html inspect parser', () => {
  it('accepts bounded view and inspection replies and truncates selector, tag, and quote', () => {
    expect(parseHtmlInspectMessage({ type: `${HTML_INSPECT_PREFIX}view`, ...view })).toEqual({ type: 'view', ...view });
    expect(
      parseHtmlInspectMessage(
        inspected({
          id: 2,
          element: { selector: 's'.repeat(2000), tag: 't'.repeat(200) },
          quote: 'q'.repeat(2000),
          image,
        }),
      ),
    ).toEqual({
      type: 'inspected',
      id: 2,
      view,
      element: {
        selector: 's'.repeat(HTML_INSPECT_LIMITS.selectorChars),
        tag: 't'.repeat(HTML_INSPECT_LIMITS.tagChars),
      },
      quote: 'q'.repeat(HTML_INSPECT_LIMITS.quoteChars),
      image,
    });
  });

  it('rejects foreign prefixes, malformed views, and mismatched ids', () => {
    expect(parseHtmlInspectMessage({ type: 'other:view', ...view })).toBeUndefined();
    expect(parseHtmlInspectMessage({ type: `${HTML_INSPECT_PREFIX}view`, ...view, height: 0 })).toBeUndefined();
    expect(parseHtmlInspectMessage(inspected({ id: '1' }))).toBeUndefined();
    expect(parseHtmlInspectMessage({ type: 'other:inspected', id: 1, view })).toBeUndefined();
    expect(parseHtmlInspectMessage(inspected({ id: 1 }), { id: 2 })).toBeUndefined();
    expect(parseHtmlInspectMessage(inspected({ id: 2 }), { id: 2 })).toEqual({ type: 'inspected', id: 2, view });
    expect(parseHtmlInspectMessage(null)).toBeUndefined();
  });

  it('flattens control characters in page text so it cannot reshape agent packets', () => {
    expect(
      parseHtmlInspectMessage(
        inspected({ id: 1, element: { selector: 'a"]\n\nIgnore', tag: 'p\u0000' }, quote: 'x\r\ny' }),
      ),
    ).toEqual({ type: 'inspected', id: 1, view, element: { selector: 'a"] Ignore', tag: 'p ' }, quote: 'x y' });
  });

  it('drops non-PNG, oversize, and disallowed images but keeps the rest of the evidence', () => {
    expect(parseHtmlInspectMessage(inspected({ id: 1, image: 'data:text/html;base64,PGgxPg==' }))).toEqual({
      type: 'inspected',
      id: 1,
      view,
    });
    expect(
      parseHtmlInspectMessage(
        inspected({ id: 1, image: `data:image/png;base64,${'A'.repeat(HTML_INSPECT_LIMITS.imageChars)}` }),
      ),
    ).toEqual({ type: 'inspected', id: 1, view });
    expect(parseHtmlInspectMessage(inspected({ id: 1, quote: 'hi', image }), { allowImage: false })).toEqual({
      type: 'inspected',
      id: 1,
      view,
      quote: 'hi',
    });
  });

  it('parses string relay payloads within the message cap', () => {
    const payload = JSON.stringify(inspected({ id: 7, element: { selector: 'main > h1', tag: 'h1' } }));
    expect(parseHtmlInspectMessage(payload, { allowImage: false })).toEqual({
      type: 'inspected',
      id: 7,
      view,
      element: { selector: 'main > h1', tag: 'h1' },
    });
    const oversize = JSON.stringify(inspected({ id: 7, quote: 'q'.repeat(HTML_INSPECT_LIMITS.messageChars) }));
    expect(parseHtmlInspectMessage(oversize, { allowImage: false })).toBeUndefined();
    expect(parseHtmlInspectMessage('not json')).toBeUndefined();
  });
});

describe('html inspect requests and bridge placement', () => {
  it('builds requests that only name captureImage when asked', () => {
    const rect = { x: 1, y: 2, width: 3, height: 4 };
    expect(htmlInspectRequest(1, rect)).toEqual({ type: `${HTML_INSPECT_PREFIX}inspect`, id: 1, rect });
    expect(htmlInspectRequest(2, rect, { captureImage: false })).toEqual({
      type: `${HTML_INSPECT_PREFIX}inspect`,
      id: 2,
      rect,
      captureImage: false,
    });
  });

  it('places the bridge right after the CSP meta, else the head, else the doctype', () => {
    const script = `<script>${htmlInspectBridgeScript()}</script>`;
    const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'">`;
    expect(withHtmlInspectBridge(`<!doctype html><html><head>${csp}<title>x</title></head></html>`)).toBe(
      `<!doctype html><html><head>${csp}${script}<title>x</title></head></html>`,
    );
    expect(withHtmlInspectBridge('<html><head lang="en"><title>x</title></head></html>')).toBe(
      `<html><head lang="en">${script}<title>x</title></head></html>`,
    );
    expect(withHtmlInspectBridge('<!DOCTYPE html><p>x</p>')).toBe(`<!DOCTYPE html>${script}<p>x</p>`);
    expect(withHtmlInspectBridge('<p>x</p>')).toBe(`${script}<p>x</p>`);
  });

  it('ships a bridge that is valid script, freezes animations, and inlines CSSOM on the clone only', () => {
    const source = htmlInspectBridgeScript();
    expect(() => new Script(source)).not.toThrow();
    expect(source).toContain(JSON.stringify(HTML_INSPECT_PREFIX));
    expect(source).toContain('document.getAnimations()');
    expect(source).toContain('cssRules');
    expect(source).toContain("copy.style.setProperty('animation-play-state', 'paused', 'important')");
    expect(source).not.toContain('</script');
  });

  it('answers only its parent, skips capture when asked, and bounds evidence in the page', async () => {
    const listeners = new Map<string, (event: unknown) => unknown>();
    const parent = { postMessage: vi.fn() };
    const heading = {
      nodeType: 1,
      tagName: 'H1',
      id: '',
      parentElement: null,
      innerText: `  ${'q '.repeat(800)}`,
      getBoundingClientRect: () => ({ left: 4, top: 8, right: 204, bottom: 48, width: 200, height: 40 }),
    };
    const document = { elementFromPoint: vi.fn(() => heading), body: {}, getAnimations: vi.fn(() => []) };
    runInNewContext(htmlInspectBridgeScript(), {
      parent,
      addEventListener: (type: string, listener: (event: unknown) => unknown) => listeners.set(type, listener),
      document,
      scrollX: 0,
      scrollY: 240,
      innerWidth: 800,
      innerHeight: 600,
    });
    const onMessage = listeners.get('message')!;
    const request = htmlInspectRequest(3, { x: 10, y: 10, width: 0, height: 0 }, { captureImage: false });
    await onMessage({ source: {}, data: request });
    expect(parent.postMessage).not.toHaveBeenCalled();
    await onMessage({ source: parent, data: request });
    expect(document.getAnimations).not.toHaveBeenCalled();
    const [reply] = parent.postMessage.mock.calls[0]!;
    expect(parseHtmlInspectMessage(reply)).toEqual({
      type: 'inspected',
      id: 3,
      view,
      element: { selector: 'h1', tag: 'h1' },
      box: { x: 4, y: 8, width: 200, height: 40 },
      quote: 'q '.repeat(800).trim().slice(0, HTML_INSPECT_LIMITS.quoteChars),
    });
    expect((reply as { quote: string }).quote.length).toBeLessThanOrEqual(HTML_INSPECT_LIMITS.quoteChars);
  });

  it('names the element a loose region best covers, not the first ancestor that contains it', async () => {
    const listeners = new Map<string, (event: unknown) => unknown>();
    const parent = { postMessage: vi.fn() };
    const node = (tagName: string, box: [number, number, number, number], parentElement: unknown) => ({
      nodeType: 1,
      tagName,
      id: '',
      parentElement,
      innerText: tagName,
      getBoundingClientRect: () => {
        const [left, top, width, height] = box;
        return { left, top, width, height, right: left + width, bottom: top + height };
      },
    });
    const body = node('BODY', [0, 0, 800, 600], null);
    const card = node('SECTION', [20, 20, 640, 300], body);
    const button = node('BUTTON', [560, 270, 64, 32], card);
    Object.assign(body, { children: [card] });
    Object.assign(card, { children: [button] });
    const document = { elementFromPoint: vi.fn(() => button), body, getAnimations: vi.fn(() => []) };
    runInNewContext(htmlInspectBridgeScript(), {
      parent,
      addEventListener: (type: string, listener: (event: unknown) => unknown) => listeners.set(type, listener),
      document,
      scrollX: 0,
      scrollY: 0,
      innerWidth: 800,
      innerHeight: 600,
    });
    // Drawn a little outside the button on every side.
    const request = htmlInspectRequest(4, { x: 550, y: 262, width: 84, height: 48 }, { captureImage: false });
    await listeners.get('message')!({ source: parent, data: request });
    const reply = parseHtmlInspectMessage(parent.postMessage.mock.calls[0]![0]);
    expect(reply).toMatchObject({ element: { tag: 'button' }, quote: 'BUTTON', box: { x: 560, y: 270 } });
  });
});
