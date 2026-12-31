import { Effect, Schema } from 'effect';
import { BaseBundlerService } from './BaseBundlerService';
import {
  childReplySchema,
  childResultSchemas,
  type ChildBundlerKey,
  type ChildMethod,
  type ChildState,
} from './childProtocol';
import { launchBundlerChild, type BundlerChildLauncher, type BundlerChildProcess } from './childLauncher';
import type { DevServerResult, PrerenderResult, RenderOptions, ServeComponentResult } from './types';

const EMPTY_STATE: ChildState = { url: null, port: null, appPath: null };
const REQUEST_TIMEOUT_MS = 120_000;

/** BaseBundlerService proxy. Vite, its watchers and SQLite never run in this owner. */
export class ChildBundlerService extends BaseBundlerService {
  private child?: BundlerChildProcess;
  private initializing?: Promise<void>;
  private closing?: Promise<void>;
  private failure?: Error;
  private state: ChildState = EMPTY_STATE;
  private sequence = 0;
  private generation = 0;
  private readonly staticWorkers = new Set<ChildBundlerService>();
  private readonly pending = new Map<
    number,
    {
      method: ChildMethod;
      resolve(value: unknown): void;
      reject(error: Error): void;
    }
  >();

  constructor(
    private readonly bundler: ChildBundlerKey = 'vite-react',
    private readonly workspaceRoot?: string,
    private readonly launch: BundlerChildLauncher = launchBundlerChild,
  ) {
    super();
  }

  getBundlerId(): string {
    return this.bundler === 'vite-react-native' ? 'vite-react-native' : 'vite';
  }
  getFrameworkId(): string {
    return 'react';
  }
  getServerUrl(): string | null {
    return this.state.url;
  }
  getServerPort(): number | null {
    return this.state.port;
  }
  getCurrentAppPath(): string | null {
    return this.state.appPath;
  }
  isServerRunning(): boolean {
    return this.state.url !== null && this.child?.connected === true;
  }

  async startDevServer(appPath: string): Promise<DevServerResult> {
    await this.initialize();
    return this.request('startDevServer', appPath) as Promise<DevServerResult>;
  }
  async serveComponent(options: RenderOptions): Promise<ServeComponentResult> {
    await this.initialize();
    return this.request('serveComponent', options) as Promise<ServeComponentResult>;
  }
  async prerenderComponent(options: RenderOptions): Promise<PrerenderResult> {
    // Reuse an existing owner child, but don't keep a new child warm just for a static build.
    if (this.initializing || this.closing) {
      await this.initialize();
      return this.request('prerenderComponent', options) as Promise<PrerenderResult>;
    }

    const worker = new ChildBundlerService(this.bundler, this.workspaceRoot, this.launch);
    this.staticWorkers.add(worker);
    try {
      await worker.initialize();
      return (await worker.request('prerenderComponent', options)) as PrerenderResult;
    } finally {
      try {
        await worker.cleanup();
      } finally {
        this.staticWorkers.delete(worker);
      }
    }
  }

  cleanup(): Promise<void> {
    if (this.closing) return this.closing;
    const child = this.child;
    if (!child && this.staticWorkers.size === 0) {
      this.generation++;
      this.failure = undefined;
      this.initializing = undefined;
      return Promise.resolve();
    }
    this.closing = Promise.all([
      child && this.close(child),
      ...Array.from(this.staticWorkers, (worker) => worker.cleanup()),
    ])
      .then(() => undefined)
      .finally(() => {
        this.generation++;
        this.child = undefined;
        this.initializing = undefined;
        this.failure = undefined;
        this.state = EMPTY_STATE;
        this.closing = undefined;
      });
    return this.closing;
  }

  private initialize(): Promise<void> {
    if (this.closing) return Promise.reject(new Error('Vite child is closing.'));
    if (this.failure) return Promise.reject(this.failure);
    const generation = this.generation;
    this.initializing ??= (async () => {
      const child = this.launch(new URL('./vite-child.mjs', import.meta.url));
      this.child = child;
      const fail = (error: Error): void => {
        if (this.child === child) this.fail(error);
      };
      child.on('error', fail);
      child.once('exit', (code, signal) => fail(new Error(`Vite child exited (code ${code}, signal ${signal}).`)));
      child.once('disconnect', () => fail(new Error('Vite child disconnected.')));
      child.on('message', (message: unknown) => {
        if (this.child !== child) return;
        const parsed = Schema.decodeUnknownResult(childReplySchema)(message);
        if (parsed._tag === 'Failure') {
          this.fail(new Error('Invalid Vite child reply.'));
          if (child.connected) child.disconnect();
          return;
        }
        const reply = parsed.success;
        const pending = this.pending.get(reply.id);
        if (!pending) return;
        this.state = reply.state;
        if (!reply.ok) {
          const error = new Error(reply.error.message);
          error.name = reply.error.name;
          if (reply.error.stack) error.stack = reply.error.stack;
          pending.reject(error);
        } else {
          const result = Schema.decodeUnknownResult(childResultSchemas[pending.method])(reply.result);
          if (result._tag === 'Success') pending.resolve(result.success);
          else {
            this.fail(new Error(`Invalid Vite child ${pending.method} result.`));
            if (child.connected) child.disconnect();
          }
        }
      });
      await this.request('initialize', { bundler: this.bundler, workspaceRoot: this.workspaceRoot });
    })().catch((error: unknown) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (this.generation === generation) this.fail(failure);
      throw failure;
    });
    return this.initializing;
  }

  private request(method: ChildMethod, params: unknown): Promise<unknown> {
    const child = this.child;
    if (this.failure) return Promise.reject(this.failure);
    if (!child?.connected) return Promise.reject(new Error('Vite child is not connected.'));
    const id = ++this.sequence;
    child.ref();
    child.channel?.ref();
    return Effect.runPromise(
      Effect.callback<unknown, { readonly _tag: 'ChildRequestFailure'; readonly error: Error }>((resume) => {
        const timer = setTimeout(() => {
          this.fail(new Error(`Vite child ${method} timed out.`));
          if (child.connected) child.disconnect();
          child.kill('SIGKILL');
        }, REQUEST_TIMEOUT_MS);
        const finish = (): void => {
          clearTimeout(timer);
          this.pending.delete(id);
          if (this.pending.size === 0) {
            child.unref();
            child.channel?.unref();
          }
        };
        this.pending.set(id, {
          method,
          resolve: (value) => {
            finish();
            resume(Effect.succeed(value));
          },
          reject: (error) => {
            finish();
            resume(Effect.fail({ _tag: 'ChildRequestFailure', error }));
          },
        });
        try {
          child.send({ id, method, params }, (error: Error | null) => {
            if (error && this.child === child) this.fail(error);
          });
        } catch (error) {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        }
        return Effect.sync(finish);
      }),
    ).catch((failure: unknown) => {
      throw typeof failure === 'object' &&
        failure !== null &&
        '_tag' in failure &&
        failure._tag === 'ChildRequestFailure' &&
        'error' in failure
        ? failure.error
        : failure;
    });
  }

  private fail(error: Error): void {
    this.failure ??= error;
    this.state = EMPTY_STATE;
    for (const pending of this.pending.values()) pending.reject(this.failure);
  }

  private async close(child: BundlerChildProcess): Promise<void> {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      this.fail(new Error('Vite child work cancelled by cleanup.'));
      return;
    }
    // Cancellation cannot wait behind a wedged Vite build. Disconnect is also the owner's lifeline.
    const exited = Effect.runPromise(
      Effect.callback<void>((resume) => {
        const onExit = () => resume(Effect.void);
        child.once('exit', onExit);
        return Effect.sync(() => {
          if ('removeListener' in child && typeof child.removeListener === 'function') {
            child.removeListener('exit', onExit);
          }
        });
      }),
    );
    const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
    child.ref();
    try {
      if (this.pending.size === 0 && !this.failure && child.connected) {
        await Promise.race([this.request('cleanup', null).catch(() => undefined), exited]);
      }
      this.fail(new Error('Vite child work cancelled by cleanup.'));
      if (child.connected) child.disconnect();
      await exited;
    } finally {
      clearTimeout(kill);
      child.unref();
    }
  }
}
