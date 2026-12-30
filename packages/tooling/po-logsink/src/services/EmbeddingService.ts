/**
 * EmbeddingService
 *
 * Generates local embeddings for log text and writes them into SQLite.
 */

import { FetchHttpClient } from 'effect/http';

import type { Log } from '../models/schema.js';
import { isEmbeddingsEnabled } from '../utils/env.js';
import type { LogStorageService } from './LogStorageService.js';

type LoaderModule = typeof import('ruvector-onnx-embeddings-wasm/loader.js');

interface Embedder {
  embedOne(text: string): Float32Array;
}

interface WasmEmbedderConfig {
  setMaxLength(len: number): WasmEmbedderConfig;
  setNormalize(normalize: boolean): WasmEmbedderConfig;
  setPooling(pooling: number): WasmEmbedderConfig;
}

interface WasmModule {
  WasmEmbedderConfig: new () => WasmEmbedderConfig;
  WasmEmbedder: {
    withConfig(modelBytes: Uint8Array, tokenizerJson: string, config: WasmEmbedderConfig): Embedder;
  };
}

interface ModelConfig {
  name: string;
  dimension: number;
  maxLength: number;
  size: string;
  description: string;
  model: string;
  tokenizer: string;
}

interface IndexedEmbeddingRow {
  log: Log;
  embedding: number[];
}

export interface CachedEmbeddingModel {
  readonly modelBytes: Uint8Array;
  readonly tokenizerJson: string;
}

export interface EmbeddingModelCache {
  readonly ensureReady: () => Promise<void>;
  readonly read: (modelName: string) => Promise<CachedEmbeddingModel>;
  readonly write: (modelName: string, files: CachedEmbeddingModel) => Promise<void>;
}

export interface EmbeddingHost {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly modelCache: EmbeddingModelCache;
  readonly loadWasmBinding: () => Promise<Record<string, unknown>>;
}

export class EmbeddingService {
  private static readonly DEFAULT_MODEL = 'all-MiniLM-L6-v2';
  private static readonly VECTOR_DIMENSION = 384;

  private embedderPromise: Promise<Embedder> | null = null;
  private modelUnavailable = false;
  private loaderPromise: Promise<LoaderModule | null> | null = null;

  constructor(
    private storage: LogStorageService,
    private host?: EmbeddingHost,
    private logger: { warn(message: string): void } = console,
  ) {}

  private get modelName(): string {
    return this.host?.env?.LOG_SINK_EMBEDDING_MODEL ?? EmbeddingService.DEFAULT_MODEL;
  }

  private isEnabled(): boolean {
    return isEmbeddingsEnabled(this.host?.env);
  }

  private async loadLoader(): Promise<LoaderModule | null> {
    if (!this.loaderPromise) {
      this.loaderPromise = import('ruvector-onnx-embeddings-wasm/loader.js').catch((error: unknown) => {
        const code =
          error && typeof error === 'object' && 'code' in error ? String((error as { code?: unknown }).code) : '';
        const message = error instanceof Error ? error.message : String(error);
        if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND' || message.includes('ruvector-onnx')) {
          return null;
        }

        throw error;
      });
    }

    return this.loaderPromise;
  }

  private async getEmbedder(): Promise<Embedder> {
    if (this.modelUnavailable) {
      throw new Error('Embedding model is not available locally');
    }

    if (!this.isEnabled()) {
      this.modelUnavailable = true;
      throw new Error('Embedding support is disabled until LOG_SINK_ENABLE_EMBEDDINGS is enabled');
    }

    if (!this.host) {
      this.modelUnavailable = true;
      throw new Error('Embedding host is unavailable; provide LogSinkHostTag with embedding capabilities');
    }

    if (!this.embedderPromise) {
      const loader = await this.loadLoader();
      if (!loader) {
        this.modelUnavailable = true;
        throw new Error('Embedding model support is disabled because ruvector-onnx-embeddings-wasm is not installed');
      }

      await this.host.modelCache.ensureReady();

      const wasmModule = (await this.host.loadWasmBinding()) as unknown as WasmModule;

      this.embedderPromise = this.createEmbedderWithCache(loader, wasmModule).catch((error) => {
        this.embedderPromise = null;
        this.modelUnavailable = true;
        throw error;
      });
    }

    return this.embedderPromise;
  }

  /**
   * Create an embedder, downloading and caching model files on disk.
   *
   * The upstream `ModelLoader` only caches in the browser Cache API which is
   * unavailable in Node.js.  We cache the ONNX model and tokenizer under
   * `~/.log-sink-mcp/<model>/` so subsequent runs skip the download.
   */
  private async createEmbedderWithCache(loader: LoaderModule, wasmModule: WasmModule): Promise<Embedder> {
    const modelName = this.modelName;
    const modelConfig = (loader as unknown as { MODELS: Record<string, ModelConfig> }).MODELS[modelName];
    if (!modelConfig) {
      throw new Error(`Unknown embedding model: ${modelName}`);
    }

    if (!this.host) {
      throw new Error('Embedding host is unavailable; provide LogSinkHostTag with embedding capabilities');
    }

    let modelBytes: Uint8Array;
    let tokenizerJson: string;

    try {
      const cached = await this.host.modelCache.read(modelName);
      modelBytes = cached.modelBytes;
      tokenizerJson = cached.tokenizerJson;
    } catch (error) {
      if ((error as { readonly code?: string }).code !== 'ENOENT') throw error;

      const fetchImpl = FetchHttpClient.Fetch.defaultValue();
      const [modelBuf, tokenizer] = await Promise.all([
        fetchImpl(modelConfig.model).then((r) => {
          if (!r.ok) throw new Error(`Failed to download model: ${r.status}`);
          return r.arrayBuffer();
        }),
        fetchImpl(modelConfig.tokenizer).then((r) => {
          if (!r.ok) throw new Error(`Failed to download tokenizer: ${r.status}`);
          return r.text();
        }),
      ]);

      modelBytes = new Uint8Array(modelBuf);
      tokenizerJson = tokenizer;

      await this.host.modelCache.write(modelName, { modelBytes, tokenizerJson });
    }
    const config = new wasmModule.WasmEmbedderConfig()
      .setMaxLength(modelConfig.maxLength)
      .setNormalize(true)
      .setPooling(0);

    return wasmModule.WasmEmbedder.withConfig(modelBytes, tokenizerJson, config);
  }

  async isAvailable(): Promise<boolean> {
    if (this.modelUnavailable) {
      return false;
    }

    try {
      await this.getEmbedder();
      return true;
    } catch (error) {
      this.logger.warn('Embedding initialization failed: ' + (error instanceof Error ? error.name : typeof error));
      return false;
    }
  }

  buildEmbeddingText(log: Log): string {
    const metadata = log.metadata
      ? typeof log.metadata === 'string'
        ? log.metadata
        : JSON.stringify(log.metadata)
      : '';

    return [
      `service: ${log.service}`,
      `level: ${log.level}`,
      `message: ${log.message}`,
      log.errorType ? `errorType: ${log.errorType}` : null,
      log.errorMessage ? `errorMessage: ${log.errorMessage}` : null,
      metadata ? `metadata: ${metadata}` : null,
    ]
      .filter(Boolean)
      .join('\n');
  }

  private normalizeVector(vector: number[]): number[] {
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
    if (norm === 0) {
      return vector;
    }

    return vector.map((value) => value / norm);
  }

  private toVector(output: unknown): number[] {
    if (output instanceof Float32Array || output instanceof Float64Array) {
      return Array.from(output);
    }

    if (Array.isArray(output) && output.length > 0 && typeof output[0] === 'number') {
      return output as number[];
    }

    if (Array.isArray(output) && output.length > 0 && Array.isArray(output[0])) {
      return output[0] as number[];
    }

    throw new Error('Unexpected embedding output shape');
  }

  async embedText(text: string): Promise<number[]> {
    const embedder = await this.getEmbedder();
    const vector = this.normalizeVector(this.toVector(embedder.embedOne(text)));

    if (vector.length !== EmbeddingService.VECTOR_DIMENSION) {
      throw new Error(`Unexpected embedding dimension ${vector.length}, expected ${EmbeddingService.VECTOR_DIMENSION}`);
    }

    return vector;
  }

  async indexLogs(logs: Log[]): Promise<void> {
    if (logs.length === 0) {
      return;
    }

    try {
      const embeddedRows: IndexedEmbeddingRow[] = [];
      for (const log of logs) {
        embeddedRows.push({
          log,
          embedding: await this.embedText(this.buildEmbeddingText(log)),
        });
      }

      const sqlite = this.storage.getSqliteClient();
      const upsert = sqlite.prepare(`
        INSERT INTO log_embeddings (log_id, embedding, service, level, created_at)
        VALUES (?, vec_f32(?), ?, ?, ?)
        ON CONFLICT(log_id) DO UPDATE SET
          embedding = excluded.embedding,
          service = excluded.service,
          level = excluded.level,
          created_at = excluded.created_at
      `);

      sqlite.exec('BEGIN');
      try {
        for (const row of embeddedRows) {
          upsert.run(
            row.log.id,
            new Uint8Array(new Float32Array(row.embedding).buffer),
            row.log.service,
            row.log.level,
            Math.floor(row.log.createdAt.getTime() / 1000),
          );
        }
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    } catch (error) {
      (this.logger ?? console).warn(
        `Skipping semantic embedding indexing: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
