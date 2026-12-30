import type { AlarmInvocationInfo, DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';

import { SessionDeadlines, type SessionDeadline } from '../../../src/composition/sessionDeadlines';

interface Env {
  ALARMS: DurableObjectNamespace;
  CALLBACK_ORIGIN: string;
}

// Only this test fixture owns an alarm. No production scheduler is installed.
export class AlarmObject {
  private readonly instance = crypto.randomUUID();
  private fetches = 0;
  private readonly deadlines: SessionDeadlines;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {
    this.deadlines = new SessionDeadlines(state.storage as unknown as DurableObjectStorage);
  }

  async fetch(request: Request): Promise<Response> {
    this.fetches++;
    if (request.method === 'POST') {
      const { name, times, failures, named, wake } = (await request.json()) as {
        name: string;
        times: number[];
        failures: number;
        named?: boolean;
        wake?: boolean;
      };
      await this.state.storage.put({ name, failures, attempts: 0 });
      if (named || wake) {
        const names: SessionDeadline[] = wake
          ? ['bot-wake', 'workflow-recovery']
          : ['computer', 'subagent-expiry', 'runner-prune', 'workflow-recovery'];
        await this.state.storage.put('named', true);
        await Promise.all(times.map((time, index) => this.deadlines.set(names[index], time)));
      } else for (const time of times) await this.state.storage.setAlarm(time);
    }
    return Response.json({
      instance: this.instance,
      alarm: await this.state.storage.getAlarm(),
      attempts: (await this.state.storage.get<number>('attempts')) ?? 0,
    });
  }

  async alarm(info: AlarmInvocationInfo): Promise<void> {
    const due: SessionDeadline[] = [];
    if (await this.state.storage.get<boolean>('named')) {
      const names: SessionDeadline[] = ['computer', 'subagent-expiry', 'runner-prune', 'workflow-recovery', 'bot-wake'];
      for (const name of names) {
        const gen = await this.deadlines.dueGeneration(name);
        if (gen !== undefined && (await this.deadlines.clearIfGen(name, gen))) due.push(name);
      }
    }
    const attempts = ((await this.state.storage.get<number>('attempts')) ?? 0) + 1;
    await this.state.storage.put('attempts', attempts);
    const failures = (await this.state.storage.get<number>('failures')) ?? 0;
    const response = await fetch(this.env.CALLBACK_ORIGIN, {
      method: 'POST',
      body: JSON.stringify({
        name: await this.state.storage.get<string>('name'),
        instance: this.instance,
        fetches: this.fetches,
        attempts,
        isRetry: info.isRetry,
        retryCount: info.retryCount,
        due,
        time: Date.now(),
      }),
    });
    if (!response.ok) throw new Error(`Alarm callback failed: ${response.status}`);
    if (attempts <= failures) throw new Error('G7 intentional alarm failure');
  }
}

export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const name = new URL(request.url).searchParams.get('id') ?? 'default';
    const stub = env.ALARMS.get(env.ALARMS.idFromName(name));
    const response = await stub.fetch(request.url, {
      method: request.method,
      body: request.method === 'POST' ? await request.text() : undefined,
    });
    return new Response(await response.text(), { status: response.status });
  },
};

export default worker;
