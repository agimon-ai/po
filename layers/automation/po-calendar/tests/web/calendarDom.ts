/// <reference types="node" />
import { createRequire } from 'node:module';

import { vi } from 'vitest';
// Reuse the web client's installed DOM and React test tools without adding package dependencies.
const webRequire = createRequire(new URL('../../../../../packages/clients/po-web/package.json', import.meta.url));
const { JSDOM } = webRequire('jsdom') as {
  JSDOM: new (
    html: string,
    options: { url: string; pretendToBeVisual: boolean },
  ) => { window: Window & typeof globalThis };
};
const dom = new JSDOM('<!doctype html><html><body></body></html>', {
  url: 'http://localhost',
  pretendToBeVisual: true,
});
vi.stubGlobal('window', dom.window);
vi.stubGlobal('document', dom.window.document);
vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
vi.stubGlobal('Element', dom.window.Element);
vi.stubGlobal('EventTarget', dom.window.EventTarget);
vi.stubGlobal('Node', dom.window.Node);
vi.stubGlobal('NodeFilter', dom.window.NodeFilter);
vi.stubGlobal('CustomEvent', dom.window.CustomEvent);
for (const name of [
  'HTMLInputElement',
  'HTMLFormElement',
  'HTMLButtonElement',
  'HTMLSelectElement',
  'HTMLTextAreaElement',
  'SVGElement',
  'DocumentFragment',
  'ShadowRoot',
  'Event',
  'KeyboardEvent',
  'MouseEvent',
  'FocusEvent',
  'DOMRect',
] as const) {
  vi.stubGlobal(name, dom.window[name]);
}
vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle);
vi.stubGlobal('MutationObserver', dom.window.MutationObserver);
vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

vi.stubGlobal('requestAnimationFrame', dom.window.requestAnimationFrame.bind(dom.window));
vi.stubGlobal('cancelAnimationFrame', dom.window.cancelAnimationFrame.bind(dom.window));
// jsdom lacks the layout and pointer-capture APIs Radix Select calls when it opens.
Object.assign(dom.window.Element.prototype, {
  scrollIntoView() {},
  hasPointerCapture: () => false,
  releasePointerCapture() {},
});
export const { act, cleanup, fireEvent, render, renderHook, waitFor } = webRequire(
  '@testing-library/react/pure',
) as typeof import('../../../../../packages/clients/po-web/node_modules/@testing-library/react/pure');
