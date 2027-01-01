import type { ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { RunnerStopButton } from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnerStopButton';
import { RunnerStopButton as NativeStopButton } from '../../src/extensions/workspaces/sessions/(frontend)/_components/RunnerStopButton.native';

// react-dom is installed here without its optional declaration package.
const domServer = 'react-dom/server';
const { renderToStaticMarkup }: { renderToStaticMarkup(element: ReactNode): string } = await import(domServer);
const pressed = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('@agimon-ai/po-native-components', () => ({
  Button: (props: Record<string, unknown> & { children?: ReactNode }) => {
    pressed.push(props);
    return <span>{props.children}</span>;
  },
}));

// Stopping beats a failure (the stop is already on its way), a failure beats plain Stop.
const cases = [
  { stopping: true, failed: true, label: 'Stopping…', variant: 'outline' },
  { stopping: false, failed: true, label: "Couldn't stop · Try again", variant: 'outline' },
  { stopping: false, failed: false, label: 'Stop', variant: 'outline' },
] as const;

it('orders Stop states the same on web: stopping, then a failed stop, then Stop', () => {
  for (const { stopping, failed, label } of cases) {
    const html = renderToStaticMarkup(
      <RunnerStopButton name="dev" stopping={stopping} failed={failed} onStop={vi.fn()} />,
    );
    expect(html).toContain(label.replaceAll("'", '&#x27;'));
    expect(html.includes('disabled=""')).toBe(stopping);
    expect(html).toContain('aria-label="Stop runner: dev"');
  }
});

it('orders Stop states the same on native, and a disabled Stop never fires', () => {
  for (const { stopping, failed, label, variant } of cases) {
    pressed.length = 0;
    const onStop = vi.fn();
    expect(
      renderToStaticMarkup(<NativeStopButton name="dev" stopping={stopping} failed={failed} onStop={onStop} />),
    ).toContain(label.replaceAll("'", '&#x27;'));
    const button = pressed[0]!;
    expect(button.variant).toBe(variant);
    expect(button.disabled).toBe(stopping);
    expect(button.accessibilityLabel).toBe('Stop runner: dev');
    (button.onPress as () => void)();
    expect(onStop).toHaveBeenCalledTimes(stopping ? 0 : 1);
  }
});
