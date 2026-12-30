import { afterEach, describe, expect, it, vi } from 'vitest';

// The exporter is module state, so each case loads a fresh copy.
async function load() {
  vi.resetModules();
  return import('../src/services/logExport');
}

function records(body: string): { body: { stringValue: string }; [key: string]: unknown }[] {
  return JSON.parse(body).resourceLogs[0].scopeLogs[0].logRecords;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('native log export', () => {
  it('holds records until a host binds, then posts OTLP the sink accepts on the flush timer', async () => {
    vi.useFakeTimers();
    const logs = await load();
    logs.recordNativeLog('error', 'narration failed', new TypeError('transport closed'));
    const send = vi.fn(async (_target: string, _body: string) => new Response('{}'));
    const unbind = logs.bindNativeLogSend(send);
    await vi.advanceTimersByTimeAsync(5000);

    expect(send).toHaveBeenCalledOnce();
    const [target, body] = send.mock.calls[0]!;
    expect(target).toBe('/api/plugins/log/v1/logs');
    const [record] = records(body);
    expect(record).toMatchObject({
      severityText: 'error',
      severityNumber: 17,
      body: { stringValue: 'narration failed' },
    });
    // The sink rejects a timeUnixNano it cannot parse.
    expect(record?.timeUnixNano).toMatch(/^\d{19}$/);
    expect(record?.attributes).toContainEqual({ key: 'exception.type', value: { stringValue: 'TypeError' } });
    unbind();
  });

  it('returns false on send failure and delivers only fresh records afterward', async () => {
    vi.useFakeTimers();
    const logs = await load();
    const send = vi.fn(async (_target: string, _body: string) => new Response('{}'));
    send.mockRejectedValueOnce(new Error('offline'));
    logs.bindNativeLogSend(send);
    logs.recordNativeLog('warn', 'lost');
    expect(await logs.flushNativeLogs()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(send).toHaveBeenCalledOnce();

    logs.recordNativeLog('warn', 'fresh');
    expect(await logs.flushNativeLogs()).toBe(true);
    expect(records(send.mock.calls[1]![1]).map((record) => record.body.stringValue)).toEqual(['fresh']);
  });

  it('drops the oldest past its bound and reports a refused batch as undelivered', async () => {
    const logs = await load();
    for (let index = 0; index < 205; index += 1) logs.recordNativeLog('warn', `m${index}`);
    const send = vi.fn(async (_target: string, _body: string) => new Response('', { status: 503 }));
    logs.bindNativeLogSend(send);

    expect(await logs.flushNativeLogs()).toBe(false);
    const batch = records(send.mock.calls[0]![1]);
    expect(batch).toHaveLength(50);
    expect(batch[0]?.body.stringValue).toBe('m5');
  });

  it('mirrors console.error into the queue and still calls the original', async () => {
    const logs = await load();
    const original = console.error;
    const inner = vi.fn();
    console.error = inner;
    try {
      logs.installNativeLogCapture();
      console.error('boom', { code: 7 });
    } finally {
      console.error = original;
    }
    expect(inner).toHaveBeenCalledWith('boom', { code: 7 });
    const send = vi.fn(async (_target: string, _body: string) => new Response('{}'));
    logs.bindNativeLogSend(send);
    expect(await logs.flushNativeLogs()).toBe(true);
    expect(records(send.mock.calls[0]![1])[0]?.body.stringValue).toBe('boom {"code":7}');
  });

  it('sends info rollups with numeric attributes as doubles', async () => {
    const logs = await load();
    logs.recordNativeLog('info', 'ui.renders', undefined, { component_name: 'SessionScreen', renders: 12 });
    const send = vi.fn(async (_target: string, _body: string) => new Response('{}'));
    logs.bindNativeLogSend(send);
    expect(await logs.flushNativeLogs()).toBe(true);
    const [record] = records(send.mock.calls[0]![1]);
    expect(record).toMatchObject({ severityText: 'info', severityNumber: 9 });
    expect(record?.attributes).toEqual([
      { key: 'component_name', value: { stringValue: 'SessionScreen' } },
      { key: 'renders', value: { doubleValue: 12 } },
    ]);
  });
});

it('sends a computer only its own records, and keeps phone records local while two computers are connected', async () => {
  const logs = await load();
  const sendA = vi.fn(async (_target: string, _body: string) => new Response('{}'));
  const sendB = vi.fn(async (_target: string, _body: string) => new Response('{}'));
  logs.bindNativeLogSend(sendA, 'a');
  // B connected last, which used to make it the destination for everything.
  const unbindB = logs.bindNativeLogSend(sendB, 'b');
  logs.recordNativeLog('error', 'about a', undefined, {}, 'a');
  logs.recordNativeLog('warn', 'about the phone');
  expect(await logs.flushNativeLogs()).toBe(true);
  expect(await logs.flushNativeLogs()).toBe(false);
  const bodies = (send: typeof sendA) =>
    send.mock.calls.flatMap(([, body]) =>
      (
        JSON.parse(body) as { resourceLogs: { scopeLogs: { logRecords: { body: { stringValue: string } }[] }[] }[] }
      ).resourceLogs[0]!.scopeLogs[0]!.logRecords.map((record) => record.body.stringValue),
    );
  expect(bodies(sendA)).toEqual(['about a']);
  expect(sendB).not.toHaveBeenCalled();
  // With one computer left, a record about the phone is no longer ambiguous.
  unbindB();
  expect(await logs.flushNativeLogs()).toBe(true);
  expect(bodies(sendA)).toEqual(['about a', 'about the phone']);
});

it('stops sending to a computer that refuses its logs until the phone connects again', async () => {
  const logs = await load();
  const refused = vi.fn(async (_target: string, _body: string) => new Response('', { status: 403 }));
  logs.bindNativeLogSend(refused, 'team');
  logs.recordNativeLog('warn', 'one', undefined, {}, 'team');
  expect(await logs.flushNativeLogs()).toBe(false);
  logs.recordNativeLog('warn', 'two', undefined, {}, 'team');
  expect(await logs.flushNativeLogs()).toBe(false);
  expect(refused).toHaveBeenCalledOnce();
  const accepted = vi.fn(async (_target: string, _body: string) => new Response('{}'));
  logs.bindNativeLogSend(accepted, 'team');
  expect(await logs.flushNativeLogs()).toBe(true);
});

it('drops debug records when minimum log level is info and emits severity 5 when debug is enabled', async () => {
  const logs = await load();
  const sent: string[] = [];
  logs.bindNativeLogSend(async (_target, body) => {
    sent.push(body);
    return new Response('{}');
  }, 'dev');
  logs.setNativeMinimumLogLevel('info');
  logs.recordNativeLog('debug', 'dropped-debug', undefined, {}, 'dev');
  expect(await logs.flushNativeLogs()).toBe(false);
  expect(sent).toHaveLength(0);

  logs.setNativeMinimumLogLevel('debug');
  logs.recordNativeLog('debug', 'kept-debug', undefined, {}, 'dev');
  expect(await logs.flushNativeLogs()).toBe(true);
  const payload = JSON.parse(sent[0]!) as {
    resourceLogs: {
      scopeLogs: { logRecords: { severityNumber: number; severityText: string; body: { stringValue: string } }[] }[];
    }[];
  };
  const record = payload.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!;
  expect(record.severityNumber).toBe(5);
  expect(record.severityText).toBe('debug');
  expect(record.body.stringValue).toBe('kept-debug');
});
