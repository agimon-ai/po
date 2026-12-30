// S2 fixture: the edge isolate inside workerd, built by the real edge pipeline (tests/isolateWorkerd.test.ts).
import { createQuickJsIsolate } from '../../../src/composition/isolate';

const isolate = createQuickJsIsolate();
const options = () => ({ deadlineMs: 2_000, signal: new AbortController().signal });

export const worker = {
  async fetch(): Promise<Response> {
    const arithmetic = await isolate.run({ source: 'return 6 * 7;', globals: {}, ...options() });
    const bridge = await isolate.run({
      source: 'return await browser.navigate({ url: "https://x.test" });',
      globals: { browser: { navigate: async ({ url }: { url: string }) => ({ title: 'X', url }) } },
      ...options(),
    });
    const timeout = await isolate.run({ source: 'while (true) {}', globals: {}, ...options(), deadlineMs: 100 });
    const after = await isolate.run({ source: 'return "still works";', globals: {}, ...options() });
    const intl = await isolate.run({
      source:
        "return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Sydney', dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23' }).format(Date.UTC(2026, 10, 13, 7, 4));",
      globals: {},
      ...options(),
    });
    return Response.json({ arithmetic, bridge, timeout, after, intl });
  },
};

export default worker;
