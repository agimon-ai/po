// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-web-components', () => ({
  Button: ({ children, onClick }: { children: ReactNode; onClick?: () => void; variant?: string }) => (
    <button type="button" onClick={onClick}>
      {children}
    </button>
  ),
}));

import { StartupGate } from '../../src/web/app/StartupGate';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('StartupGate', () => {
  it('keeps children unmounted while identity startup is pending and mounts once resolved', async () => {
    let resolve!: () => void;
    const initialize = vi.fn(
      () =>
        new Promise<void>((res) => {
          resolve = res;
        }),
    );

    render(
      <StartupGate initialize={initialize}>
        <div data-testid="app-mounted">Ready</div>
      </StartupGate>,
    );

    expect(screen.getByTestId('connection-loading')).toBeTruthy();
    expect(screen.queryByTestId('app-mounted')).toBeNull();
    expect(initialize).toHaveBeenCalledTimes(1);

    resolve();

    await waitFor(() => expect(screen.getByTestId('app-mounted')).toBeTruthy());
    expect(screen.queryByTestId('connection-loading')).toBeNull();
    expect(screen.queryByTestId('connection-error')).toBeNull();
  });

  it('shows recoverable retry UI on rejection, preserves the gate, and mounts after retry succeeds', async () => {
    const firstError = new Error('storage denied');
    const secondError = new Error('lock unavailable');
    let resolveThird!: () => void;
    const initialize = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(firstError)
      .mockRejectedValueOnce(secondError)
      .mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            resolveThird = res;
          }),
      );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    render(
      <StartupGate initialize={initialize}>
        <div data-testid="app-mounted">Ready</div>
      </StartupGate>,
    );

    await waitFor(() => expect(screen.getByTestId('connection-error')).toBeTruthy());
    expect(screen.queryByTestId('app-mounted')).toBeNull();
    expect(log).toHaveBeenCalledWith('Client identity startup failed.', firstError);
    expect(initialize).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(initialize).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(log).toHaveBeenCalledWith('Client identity startup failed.', secondError));
    expect(screen.getByTestId('connection-error')).toBeTruthy();
    expect(screen.queryByTestId('app-mounted')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByTestId('connection-loading')).toBeTruthy();
    expect(screen.queryByTestId('app-mounted')).toBeNull();
    await waitFor(() => expect(initialize).toHaveBeenCalledTimes(3));

    resolveThird();
    await waitFor(() => expect(screen.getByTestId('app-mounted')).toBeTruthy());
    expect(screen.queryByTestId('connection-error')).toBeNull();
  });

  it('ignores rejection completion after unmount', async () => {
    let reject!: (reason?: unknown) => void;
    const initialize = vi.fn(
      () =>
        new Promise<void>((_res, rej) => {
          reject = rej;
        }),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const error = new Error('unmounted failure');

    const { unmount } = render(
      <StartupGate initialize={initialize}>
        <div data-testid="app-mounted">Ready</div>
      </StartupGate>,
    );

    unmount();
    reject(error);

    await waitFor(() => expect(log).toHaveBeenCalledWith('Client identity startup failed.', error));
  });
});
