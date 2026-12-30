import { beforeEach, describe, expect, it, vi } from 'vitest';

type Slot = unknown;
const harness = vi.hoisted(() => ({
  slots: [] as Slot[],
  index: 0,
  effects: [] as Array<() => void | (() => void)>,
}));

vi.mock('react', () => ({
  useState: (initial: unknown) => {
    const index = harness.index++;
    if (!(index in harness.slots)) harness.slots[index] = initial;
    return [
      harness.slots[index],
      (next: unknown) => {
        harness.slots[index] =
          typeof next === 'function' ? (next as (value: unknown) => unknown)(harness.slots[index]) : next;
      },
    ];
  },
  useRef: (initial: unknown) => {
    const index = harness.index++;
    if (!(index in harness.slots)) harness.slots[index] = { current: initial };
    return harness.slots[index];
  },
  useEffect: (effect: () => void | (() => void), deps: unknown[]) => {
    const index = harness.index++;
    const previous = harness.slots[index] as unknown[] | undefined;
    if (!previous || deps.some((dep, at) => dep !== previous[at])) {
      harness.slots[index] = deps;
      harness.effects.push(effect);
    }
  },
}));

const { useAssistantWake } = await import('../../src/web/stores/useAssistantWake');

const HOUR_MS = 3_600_000;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Call = { url: string; init?: RequestInit };
function readBody(call: Call | undefined): unknown {
  const body = call?.init?.body;
  if (typeof body !== 'string') throw new Error('Expected a JSON request body');
  return JSON.parse(body);
}

function transport(replies: Array<(call: Call) => Response | undefined>) {
  const calls: Call[] = [];
  const request = vi.fn(async (url: string, init?: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    for (const reply of replies) {
      const response = reply(call);
      if (response) return response;
    }
    throw new Error(`unexpected request ${url}`);
  });
  return { request, calls };
}

const isWakeRoute = (call: Call) => call.url.endsWith('/bot');
const isProfileRoute = (call: Call) => call.url.includes('profile');

async function mount(request: (url: string, init?: RequestInit) => Promise<Response>) {
  const render = () => {
    harness.index = 0;
    return useAssistantWake(request, 'session-1', 'profile-a');
  };
  render();
  for (const effect of harness.effects.splice(0)) effect();
  await vi.waitFor(() => expect(render().settings).toBeDefined());
  return render;
}

beforeEach(() => {
  harness.slots = [];
  harness.index = 0;
  harness.effects = [];
});

describe('useAssistantWake', () => {
  it('loads the session override and the profile period with GET', async () => {
    const { request, calls } = transport([
      (call) => (isWakeRoute(call) ? json({ bot: { wakePeriodMs: 2 * HOUR_MS }, revision: 3 }) : undefined),
      (call) => (isProfileRoute(call) ? json({ wakePeriodMs: 24 * HOUR_MS }) : undefined),
    ]);
    const render = await mount(request);
    const wake = render();
    expect(calls[0]?.init?.method).toBeUndefined();
    expect(wake.settings).toMatchObject({
      revision: 3,
      overrideMs: 2 * HOUR_MS,
      inheritedMs: 24 * HOUR_MS,
      usesProfile: true,
    });
    expect(wake.inheritedLabel).toBe('1 day');
    expect(wake.summary).toBe('2 hours · Session override');
    expect(wake.minutes).toBe(120);
  });

  it('saves a new period with PUT and the loaded revision', async () => {
    const { request, calls } = transport([
      (call) =>
        isWakeRoute(call) && call.init?.method === 'PUT'
          ? json({ bot: { wakePeriodMs: HOUR_MS / 2 }, revision: 4 })
          : undefined,
      (call) => (isWakeRoute(call) ? json({ bot: {}, revision: 3 }) : undefined),
      (call) => (isProfileRoute(call) ? json({}, 404) : undefined),
    ]);
    const render = await mount(request);
    await expect(render().save(HOUR_MS / 2)).resolves.toBe(true);
    const put = calls.find((call) => call.init?.method === 'PUT');
    expect(readBody(put)).toEqual({ wakePeriodMs: HOUR_MS / 2, revision: 3 });
    const wake = render();
    expect(wake.settings?.revision).toBe(4);
    expect(wake.settings?.overrideMs).toBe(HOUR_MS / 2);
    expect(wake.error).toBe('');
  });

  it('reports a 409 conflict without replaying, then retries with the fresher revision', async () => {
    let puts = 0;
    const { request, calls } = transport([
      (call) => {
        if (!isWakeRoute(call) || call.init?.method !== 'PUT') return undefined;
        puts += 1;
        return puts === 1
          ? json({ bot: { wakePeriodMs: 3 * HOUR_MS }, revision: 5 }, 409)
          : json({ bot: { wakePeriodMs: HOUR_MS }, revision: 6 });
      },
      (call) => (isWakeRoute(call) ? json({ bot: {}, revision: 4 }) : undefined),
      (call) => (isProfileRoute(call) ? json({ wakePeriodMs: HOUR_MS }) : undefined),
    ]);
    const render = await mount(request);
    await expect(render().save(2 * HOUR_MS)).resolves.toBe(false);
    let wake = render();
    expect(puts).toBe(1);
    expect(wake.error).toBe('The period changed elsewhere. Review the saved period before trying again.');
    expect(wake.settings?.revision).toBe(5);
    expect(wake.settings?.overrideMs).toBe(3 * HOUR_MS);

    await expect(wake.save(HOUR_MS)).resolves.toBe(true);
    const bodies = calls.filter((call) => call.init?.method === 'PUT').map(readBody);
    expect(bodies).toEqual([
      { wakePeriodMs: 2 * HOUR_MS, revision: 4 },
      { wakePeriodMs: HOUR_MS, revision: 5 },
    ]);
    wake = render();
    expect(wake.settings?.revision).toBe(6);
    expect(wake.error).toBe('');
  });
});
