// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

type ProbeProps = {
  onLoad: (event: { nativeEvent: { source: { width: number; height: number } } }) => void;
  onError: (event: { nativeEvent: { error: unknown } }) => void;
};
const native = vi.hoisted(() => ({
  getSize: vi.fn(),
  probes: [] as ProbeProps[],
}));
vi.mock('react-native', () => ({
  Image: Object.assign(
    (props: ProbeProps) => {
      native.probes.push(props);
      return null;
    },
    { getSize: native.getSize },
  ),
}));
vi.mock('@agimon-ai/po-native-components', () => ({ Spinner: () => null }));

import { AuthorImageMeasure } from '../../src/extensions/workspaces/sessions/(frontend)/_components/AuthorImageMeasure.native';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function measure(uri: string) {
  const onMeasured = vi.fn();
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(AuthorImageMeasure, { uri, onMeasured })));
  return { onMeasured, unmount: () => act(() => root.unmount()) };
}

describe('AuthorImageMeasure', () => {
  it('reports the Image.getSize result without drawing a probe', async () => {
    native.probes.length = 0;
    native.getSize.mockImplementationOnce((_uri: string, done: (width: number, height: number) => void) =>
      done(640, 480),
    );
    const { onMeasured } = await measure('data:image/png;base64,AA==');
    expect(onMeasured).toHaveBeenCalledExactlyOnceWith({ width: 640, height: 480 });
    expect(native.probes).toEqual([]);
  });

  it('falls back to a drawn probe when getSize rejects a data URI, as Android does', async () => {
    native.probes.length = 0;
    native.getSize.mockImplementationOnce((_uri: string, _done: unknown, failed: (error: Error) => void) =>
      failed(new Error('Unsupported uri scheme for encoded image fetch')),
    );
    const { onMeasured } = await measure('data:image/png;base64,AA==');
    expect(onMeasured).not.toHaveBeenCalled();
    await act(async () => native.probes.at(-1)!.onLoad({ nativeEvent: { source: { width: 1200, height: 800 } } }));
    expect(onMeasured).toHaveBeenCalledExactlyOnceWith({ width: 1200, height: 800 });
  });

  it('reports a probe failure as an error', async () => {
    native.probes.length = 0;
    native.getSize.mockImplementationOnce((_uri: string, _done: unknown, failed: (error: Error) => void) =>
      failed(new Error('unsupported')),
    );
    const { onMeasured } = await measure('data:image/png;base64,AA==');
    await act(async () => native.probes.at(-1)!.onError({ nativeEvent: { error: 'decode failed' } }));
    expect(onMeasured).toHaveBeenCalledExactlyOnceWith({ error: 'decode failed' });
  });

  it('ignores a late getSize answer after unmount', async () => {
    let late: ((width: number, height: number) => void) | undefined;
    native.getSize.mockImplementationOnce((_uri: string, done: (width: number, height: number) => void) => {
      late = done;
    });
    const { onMeasured, unmount } = await measure('data:image/png;base64,AA==');
    unmount();
    late!(10, 10);
    expect(onMeasured).not.toHaveBeenCalled();
  });
});
