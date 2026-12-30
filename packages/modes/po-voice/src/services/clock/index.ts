import type { IClock, TimerHandle } from '../../types';

export class SystemClock implements IClock {
  now(): number {
    return Date.now();
  }
  setInterval(callback: () => void, milliseconds: number): TimerHandle {
    return setInterval(callback, milliseconds);
  }
  setTimeout(callback: () => void, milliseconds: number): TimerHandle {
    return setTimeout(callback, milliseconds);
  }
  clear(handle: TimerHandle): void {
    clearTimeout(handle);
  }
}
