import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ BrowserWindow: class {} }));

const { settle } = await import('../../src/adapters/pageCapture');

/** A page whose first in-page wait is orphaned by a Vite reload, like Electron's executeJavaScript. */
class ReloadingPage extends EventEmitter {
  runs = 0;

  executeJavaScript(): Promise<unknown> {
    this.runs++;
    if (this.runs === 1) {
      queueMicrotask(() => this.emit('did-navigate'));
      return new Promise(() => undefined);
    }
    return Promise.resolve(undefined);
  }
}

describe('page settling', () => {
  it('waits again on the reloaded document instead of hanging on the old one', async () => {
    const page = new ReloadingPage();
    await settle(page as never);
    expect(page.runs).toBe(2);
    expect(page.listenerCount('did-navigate')).toBe(0);
  });
});
