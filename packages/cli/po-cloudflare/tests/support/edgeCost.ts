export type Target = 'identity-1' | 'account:<personKey>' | 'PoWorkspaceObject' | 'org-colocated';

// One instance per write or batch. Count attempts, including failed requests, not billed dollars.
export class EdgeCost {
  readonly counts = { classA: 0, classB: 0, puts: 0, rpcs: 0, refcountRpcs: 0 };
  readonly samples: { target: Target; ms: number }[] = [];
  constructor(private readonly now: () => number = () => performance.now()) {}

  bucket<T extends object>(bucket: T): T {
    const counts = this.counts;
    const wrap = <U extends object>(value: U) => this.bucket(value);
    return new Proxy(bucket, {
      get(target, key) {
        const method = Reflect.get(target, key);
        if (typeof method !== 'function') return method;
        return (...args: unknown[]) => {
          if (key === 'put') counts.puts++;
          if (
            key === 'put' ||
            key === 'list' ||
            key === 'createMultipartUpload' ||
            key === 'uploadPart' ||
            key === 'complete'
          )
            counts.classA++;
          if (key === 'head' || key === 'get') counts.classB++;
          const result = Reflect.apply(method, target, args);
          if (key === 'createMultipartUpload') return result.then(wrap);
          if (key === 'resumeMultipartUpload') return wrap(result);
          return result;
        };
      },
    });
  }

  // Wrap at the binding boundary so a second call within one logical read is counted too.
  stub<T extends object>(target: Target, stub: T): T {
    return new Proxy(stub, {
      get: (receiver, key) => {
        const method = Reflect.get(receiver, key);
        if (typeof method !== 'function') return method;
        return (...args: unknown[]) =>
          this.rpc(
            target,
            () => Reflect.apply(method, receiver, args),
            /refcount/i.test(String(key)) ? 'refcount' : undefined,
          );
      },
    });
  }

  async rpc<T>(target: Target, call: () => Promise<T>, kind?: 'refcount'): Promise<T> {
    this.counts.rpcs++;
    if (kind === 'refcount') this.counts.refcountRpcs++;
    const start = this.now();
    try {
      return await call();
    } finally {
      this.samples.push({ target, ms: this.now() - start });
    }
  }
}

export function latency(ms: number[], elapsedMs: number) {
  if (!ms.length || elapsedMs <= 0) throw new Error('Expected a nonempty measurement window');
  return {
    calls: ms.length,
    rps: (1000 * ms.length) / elapsedMs,
    p95Ms: [...ms].sort((a, b) => a - b)[Math.ceil(ms.length * 0.95) - 1],
  };
}
