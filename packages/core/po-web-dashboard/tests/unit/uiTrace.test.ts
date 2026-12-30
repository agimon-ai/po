import { Store } from '@tanstack/store';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { flushUiTrace, noteRender, setUiTraceSink, traceStore, type UiTraceRecord } from '../../src/web/lib/uiTrace';

afterEach(() => {
  setUiTraceSink(undefined);
  vi.useRealTimers();
});

function bind(): UiTraceRecord[][] {
  const windows: UiTraceRecord[][] = [];
  vi.useFakeTimers({ now: 0 });
  setUiTraceSink((records) => windows.push(records));
  return windows;
}

describe('ui trace', () => {
  it('counts nothing until a sink is bound', () => {
    const store = traceStore('idle', new Store({ count: 0 }));
    store.setState((state) => ({ count: state.count + 1 }));
    const windows = bind();
    flushUiTrace(10_000);
    expect(windows).toEqual([]);
  });

  it('names the changed fields and collapses ids so none reach telemetry', () => {
    const windows = bind();
    const store = traceStore(
      'sessions',
      new Store<{ byId: Record<string, { updatedAt: number; name: string }>; open: boolean }>({
        byId: { 'a1b2-c3d4-e5f6-0000-11112222': { updatedAt: 0, name: 'x' } },
        open: false,
      }),
    );
    for (let tick = 1; tick <= 3; tick += 1)
      store.setState((state) => ({
        ...state,
        byId: {
          'a1b2-c3d4-e5f6-0000-11112222': { ...state.byId['a1b2-c3d4-e5f6-0000-11112222']!, updatedAt: tick },
        },
      }));
    store.setState((state) => ({ ...state }));
    flushUiTrace(10_000);
    expect(windows[0]).toEqual([
      {
        event: 'ui.store_updates',
        level: 'info',
        attributes: {
          store_name: 'sessions',
          updates: 4,
          per_second: 0.4,
          window_ms: 10_000,
          changed_state: 'byId.-.updatedAt:3 -same:1',
        },
      },
    ]);
  });

  it('warns on a render storm and reports timings', () => {
    const windows = bind();
    for (let render = 0; render < 400; render += 1) {
      noteRender('Timeline');
      noteRender('Timeline', 2);
    }
    noteRender('Composer');
    flushUiTrace(10_000);
    expect(windows[0]?.map((record) => [record.attributes.component_name, record.level])).toEqual([
      ['Timeline', 'warn'],
      ['Composer', 'info'],
    ]);
    expect(windows[0]?.[0]?.attributes).toMatchObject({ renders: 400, avg_ms: 2, max_ms: 2, total_ms: 800 });
  });
});
