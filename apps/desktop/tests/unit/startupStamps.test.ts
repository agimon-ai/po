import { describe, expect, it } from 'vitest';

import { createStartupStamps } from '../../src/services/startupStamps';

describe('startup stamps', () => {
  it('records each stage once, with one clock behind both values', () => {
    const lines: string[] = [];
    let now = 0;
    const stamp = createStartupStamps({ timeOrigin: 1_000, now: () => (now += 10.12345) }, (line) => lines.push(line));

    stamp('app-ready');
    stamp('main-window-first-shown');
    stamp('app-ready');
    stamp('headless-health-ready');
    stamp('main-window-first-shown');
    stamp('presentation-health-ready');
    stamp('headless-health-ready');

    expect(lines).toEqual([
      'startup-stamp {"stage":"app-ready","at":1010,"elapsedMs":10.123}',
      'startup-stamp {"stage":"main-window-first-shown","at":1020,"elapsedMs":20.247}',
      'startup-stamp {"stage":"headless-health-ready","at":1030,"elapsedMs":30.37}',
      'startup-stamp {"stage":"presentation-health-ready","at":1040,"elapsedMs":40.494}',
    ]);
  });
});
