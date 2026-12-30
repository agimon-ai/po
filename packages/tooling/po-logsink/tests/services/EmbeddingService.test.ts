/**
 * EmbeddingService Tests
 */

import { Layer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createContainer, EmbeddingServiceTag, type LogSinkHost, LogSinkHostTag } from '../../src/container/index.js';
import { type EmbeddingHost, EmbeddingService } from '../../src/services/EmbeddingService.js';
import type { LogStorageService } from '../../src/services/LogStorageService.js';

function createMockEmbeddingHost(overrides: Partial<EmbeddingHost> = {}): EmbeddingHost {
  return {
    env: overrides.env,
    modelCache: overrides.modelCache ?? {
      ensureReady: vi.fn().mockResolvedValue(undefined),
      read: vi.fn(),
      write: vi.fn().mockResolvedValue(undefined),
    },
    loadWasmBinding: overrides.loadWasmBinding ?? vi.fn(),
  };
}
const logScope = {
  sessionId: null,
  workflowRunId: null,
  workflowName: null,
  jobName: null,
  jobId: null,
  agentName: null,
  parentSessionId: null,
  workflowRunKey: null,
  workflowId: null,
  workflowWorkspace: null,
  stepName: null,
  phase: null,
  signalType: 'log',
  durationMs: null,
};

describe('EmbeddingService', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.LOG_SINK_ENABLE_EMBEDDINGS;
  });

  it('should be a class that can be imported', () => {
    expect(EmbeddingService).toBeDefined();
    expect(typeof EmbeddingService).toBe('function');
  });

  it('should be disabled by default until LOG_SINK_ENABLE_EMBEDDINGS is set', async () => {
    const host = createMockEmbeddingHost({ env: {} });
    const service = new EmbeddingService({} as LogStorageService, host);
    const loadLoaderSpy = vi.spyOn(service as unknown as { loadLoader: () => Promise<unknown> }, 'loadLoader');

    await expect(service.isAvailable()).resolves.toBe(false);
    expect(loadLoaderSpy).not.toHaveBeenCalled();
    expect(host.loadWasmBinding).not.toHaveBeenCalled();
  });

  it('should attempt to load embeddings when the flag is enabled', async () => {
    const host = createMockEmbeddingHost({ env: { LOG_SINK_ENABLE_EMBEDDINGS: 'true' } });
    const service = new EmbeddingService({} as LogStorageService, host);
    const loadLoaderSpy = vi
      .spyOn(service as unknown as { loadLoader: () => Promise<unknown> }, 'loadLoader')
      .mockResolvedValue(null);

    await expect(service.isAvailable()).resolves.toBe(false);
    expect(loadLoaderSpy).toHaveBeenCalledTimes(1);
    expect(host.loadWasmBinding).not.toHaveBeenCalled();
  });

  it('should stay disabled when no host is provided even if process.env has the flag set', async () => {
    process.env.LOG_SINK_ENABLE_EMBEDDINGS = 'true';
    const service = new EmbeddingService({} as LogStorageService);
    const loadLoaderSpy = vi.spyOn(service as unknown as { loadLoader: () => Promise<unknown> }, 'loadLoader');

    await expect(service.isAvailable()).resolves.toBe(false);
    expect(loadLoaderSpy).not.toHaveBeenCalled();
  });

  it('wires embedding host via LogSinkHostTag in createContainer', async () => {
    const modelCache = {
      ensureReady: vi.fn().mockResolvedValue(undefined),
      read: vi.fn(),
      write: vi.fn().mockResolvedValue(undefined),
    };
    const loadWasmBinding = vi.fn();
    const host: LogSinkHost = {
      listProcesses: vi.fn().mockResolvedValue([]),
      hostName: () => 'test-host',
      statFile: vi.fn().mockResolvedValue({ size: 0 }),
      path: {
        resolve: (...parts) => parts.join('/'),
        join: (...parts) => parts.join('/'),
        isAbsolute: (p) => p.startsWith('/'),
      },
      env: { LOG_SINK_ENABLE_EMBEDDINGS: 'true' },
      embeddings: { modelCache, loadWasmBinding },
    };

    const container = createContainer(Layer.succeed(LogSinkHostTag, host));
    const service = container.get(EmbeddingServiceTag);
    const loadLoaderSpy = vi
      .spyOn(service as unknown as { loadLoader: () => Promise<unknown> }, 'loadLoader')
      .mockResolvedValue(null);

    await expect(service.isAvailable()).resolves.toBe(false);
    expect(loadLoaderSpy).toHaveBeenCalledTimes(1);
  });

  it.each(['cached', 'missing', 'inaccessible'] as const)(
    'handles %s model files asynchronously via injected cache',
    async (state) => {
      const modelBytes = new Uint8Array([1, 2, 3]);
      const tokenizer = '{"version":"1.0"}';
      const ensureReady = vi.fn().mockResolvedValue(undefined);
      const read = vi.fn();
      const write = vi.fn().mockResolvedValue(undefined);
      const host = createMockEmbeddingHost({
        env: { LOG_SINK_ENABLE_EMBEDDINGS: 'true' },
        modelCache: { ensureReady, read, write },
      });
      const service = new EmbeddingService({} as LogStorageService, host) as unknown as {
        createEmbedderWithCache(loader: unknown, wasmModule: unknown): Promise<unknown>;
      };
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const embedder = { embedOne: vi.fn() };
      const withConfig = vi.fn().mockReturnValue(embedder);
      class Config {
        setMaxLength() {
          return this;
        }
        setNormalize() {
          return this;
        }
        setPooling() {
          return this;
        }
      }
      const loader = {
        MODELS: {
          'all-MiniLM-L6-v2': {
            model: 'https://model.test/model',
            tokenizer: 'https://model.test/tokenizer',
            maxLength: 128,
          },
        },
      };
      const wasmModule = { WasmEmbedderConfig: Config, WasmEmbedder: { withConfig } };
      if (state === 'cached') {
        read.mockResolvedValueOnce({ modelBytes, tokenizerJson: tokenizer });
      } else {
        read.mockRejectedValue(Object.assign(new Error(state), { code: state === 'missing' ? 'ENOENT' : 'EACCES' }));
        fetchSpy.mockResolvedValueOnce(new Response(modelBytes)).mockResolvedValueOnce(new Response(tokenizer));
      }

      const result = service.createEmbedderWithCache(loader, wasmModule);
      if (state === 'inaccessible') {
        await expect(result).rejects.toThrow('inaccessible');
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        return;
      }
      await expect(result).resolves.toBe(embedder);
      expect(withConfig).toHaveBeenCalledWith(modelBytes, tokenizer, expect.any(Config));
      expect(fetchSpy).toHaveBeenCalledTimes(state === 'missing' ? 2 : 0);
      expect(write).toHaveBeenCalledTimes(state === 'missing' ? 1 : 0);
      if (state === 'missing') {
        expect(write).toHaveBeenCalledWith('all-MiniLM-L6-v2', { modelBytes, tokenizerJson: tokenizer });
      }
    },
  );

  it('should build a stable embedding text payload', () => {
    const service = Object.create(EmbeddingService.prototype) as EmbeddingService;

    const text = service.buildEmbeddingText({
      ...logScope,
      id: '01',
      timestamp: new Date('2026-01-01T00:00:00.000Z'),
      level: 'error',
      message: 'timeout while connecting',
      traceId: null,
      spanId: null,
      parentSpanId: null,
      service: 'api',
      hostname: 'host-1',
      pid: 123,
      metadata: { retryCount: 3 },
      errorType: 'TimeoutError',
      errorMessage: 'request timed out',
      errorStack: null,
      createdAt: new Date('2026-01-01T00:00:01.000Z'),
    });

    expect(text).toContain('service: api');
    expect(text).toContain('level: error');
    expect(text).toContain('message: timeout while connecting');
    expect(text).toContain('errorType: TimeoutError');
    expect(text).toContain('metadata: {"retryCount":3}');
  });

  it('should skip indexing when the embedding model is unavailable locally', async () => {
    process.env.LOG_SINK_ENABLE_EMBEDDINGS = 'true';
    const service = Object.create(EmbeddingService.prototype) as EmbeddingService;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    (service as unknown as { getEmbedder: () => Promise<unknown> }).getEmbedder = vi
      .fn()
      .mockRejectedValue(new Error('model missing'));

    await expect(
      service.indexLogs([
        {
          ...logScope,
          id: '01',
          timestamp: new Date('2026-01-01T00:00:00.000Z'),
          level: 'info',
          message: 'background indexing',
          traceId: null,
          spanId: null,
          parentSpanId: null,
          service: 'api',
          hostname: null,
          pid: null,
          metadata: null,
          errorType: null,
          errorMessage: null,
          errorStack: null,
          createdAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ]),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith('Skipping semantic embedding indexing: model missing');
    warn.mockRestore();
  });
});
