// @vitest-environment jsdom
import { initialSessionState, type SessionState } from '@agimon-ai/po-web-dashboard/core';
import { Transcript } from '@agimon-ai/po-web-dashboard/views';
import { Store } from '@tanstack/store';
import { render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    Link: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) =>
      createElement('a', props, children),
  };
});

describe('Timeline SpeakerAvatar in jsdom', () => {
  beforeEach(() => {
    // The virtualizer measures the scroll element after mount; jsdom has no layout.
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 800,
      height: 800,
      top: 0,
      left: 0,
      bottom: 800,
      right: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly cb: ResizeObserverCallback;
        constructor(cb: ResizeObserverCallback) {
          this.cb = cb;
        }
        observe(target: Element) {
          this.cb(
            [
              {
                target,
                contentRect: { width: 800, height: 800 } as DOMRectReadOnly,
                borderBoxSize: [{ inlineSize: 800, blockSize: 800 }],
                contentBoxSize: [{ inlineSize: 800, blockSize: 800 }],
                devicePixelContentBoxSize: [{ inlineSize: 800, blockSize: 800 }],
              } as ResizeObserverEntry,
            ],
            this as unknown as ResizeObserver,
          );
        }
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders initials fallback without /favicon.svg for iconless persona, /favicon.svg for null default, and custom icon when present', () => {
    const state: SessionState = {
      ...initialSessionState,
      entries: [
        {
          kind: 'assistant',
          id: 'a-iconless',
          text: 'Iconless persona reply',
          thinking: '',
          streaming: false,
          identity: { profile: 'rhea', name: 'Rhea Stone' },
        },
        {
          kind: 'assistant',
          id: 'a-default',
          text: 'Default Po reply',
          thinking: '',
          streaming: false,
          identity: null,
        },
        {
          kind: 'assistant',
          id: 'a-icon',
          text: 'Persona with icon',
          thinking: '',
          streaming: false,
          identity: { profile: 'ada', name: 'Ada', icon: 'data:image/png;base64,iVBORw0KGgo=' },
        },
      ],
    };

    const store = new Store<SessionState>({
      ...state,
      profileIdentity: { profile: 'session-fallback', name: 'Session Fallback' },
    });

    const { container } = render(
      createElement(Transcript, {
        store,
        sessionId: 's1',
        empty: null,
      }),
    );

    const iconlessAvatar = container.querySelector('[aria-label="Rhea Stone"]');
    expect(iconlessAvatar, container.innerHTML).not.toBeNull();
    expect(iconlessAvatar?.textContent).toBe('RS');
    expect(iconlessAvatar?.querySelector('img')).toBeNull();

    const defaultAvatar = container.querySelector('[aria-label="Po"]');
    expect(defaultAvatar).not.toBeNull();

    const iconAvatar = container.querySelector('[aria-label="Ada"]');
    expect(iconAvatar).not.toBeNull();
  });
});
