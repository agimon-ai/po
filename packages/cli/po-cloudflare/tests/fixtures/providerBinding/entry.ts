/// <reference types="@cloudflare/workers-types" />
import { createCloudflarePhotonImages } from '@agimon-ai/po-agent/images/cloudflare';
import { normalizeContext, type Model } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { DurableObject, env } from 'cloudflare:workers';

import { createSessionIsolate } from '../../../src/composition/isolateBinding';

export class TestSession extends DurableObject {
  async run(source: string) {
    const controller = new AbortController();
    const denied = Object.assign(new Error('Approval required'), { code: 'DENIED' });
    let uncaught: string | undefined;
    const diagnostics: string[] = [];
    const result = await createSessionIsolate(this.ctx.id.toString()).run({
      source,
      signal: controller.signal,
      deadlineMs: 3000,
      globals: {
        tools: {
          read: (key: string) => 'local:' + key,
          write: () => {
            throw denied;
          },
          stop: () => controller.abort(),
        },
      },
      guestSources: { tools: '(host) => ({ ...host, answer: () => host.read("answer") })' },
      onUncaught(origin, error) {
        uncaught = error === denied ? 'original' : origin;
      },
      onDiagnostic(message) {
        diagnostics.push(message);
      },
    });
    return { result, uncaught, diagnostics };
  }
}
const model: Model<'openai-completions'> = {
  id: 'fixture',
  name: 'Fixture',
  provider: 'fixture',
  api: 'openai-completions',
  baseUrl: 'https://fixture.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 256,
};

export default {
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (path === '/image') {
      const png = Uint8Array.from(
        atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='),
        (c) => c.charCodeAt(0),
      );
      return Response.json(
        await createCloudflarePhotonImages().prepare(png, 'image/png', { maxWidth: 1, maxHeight: 1, maxBytes: 1024 }),
      );
    }
    if (path === '/code') {
      const { SESSIONS } = env as { SESSIONS: { getByName(name: string): Pick<TestSession, 'run'> } };
      return Response.json(await SESSIONS.getByName('test').run(await request.text()));
    }
    const controller = new AbortController();
    const observed: string[] = [];
    const context = normalizeContext({ messages: [{ role: 'user', content: 'test', timestamp: 1 }] });
    const api = openAICompletionsApi();
    const stream = api[path === '/cancel' ? 'stream' : 'streamSimple'](model, context, {
      apiKey: 'fixture-key',
      signal: controller.signal,
      maxRetries: 0,
      onPayload(payload) {
        observed.push('payload');
        if (path === '/deny') throw new Error('Request refused');
        return { ...(payload as object), temperature: 0.25 };
      },
      async fetch(input) {
        observed.push('fetch');
        const outgoing = new Request(input);
        const body = (await outgoing.json()) as { temperature: number };
        if (outgoing.headers.get('authorization') === 'Bearer fixture-key' && body.temperature === 0.25)
          observed.push('authorized');
        const chunks = [
          { delta: { content: 'hello' }, finish_reason: null },
          {
            delta: {
              tool_calls: [{ index: 0, id: 'call1', type: 'function', function: { name: 'read', arguments: '{}' } }],
            },
            finish_reason: 'tool_calls',
          },
        ];
        return new Response(
          chunks.map((choice) => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join('') +
            'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        );
      },
      onResponse({ status }) {
        observed.push(String(status));
        if (path === '/cancel') controller.abort();
      },
    });
    for await (const event of stream) {
      observed.push(event.type);
      if (event.type === 'error') observed.push(event.error.errorMessage ?? 'unknown');
    }
    return Response.json({ observed, result: await stream.result() });
  },
};
