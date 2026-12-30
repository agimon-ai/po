/**
 * Maps forbidden Node built-ins and ambient process globals to their verified
 * Po DI replacements, distinguishing stdlib-compatible facades from
 * purpose-built security/execution contracts.
 */
export function formatBuiltinGuidance(items: readonly string[]): string {
  const hints = new Set<string>();
  let hasUnmapped = false;

  for (const raw of items) {
    const cleaned = raw.replace(/^['"]|['"]$/gu, '');
    const normalized = cleaned.startsWith('node:') ? cleaned.slice('node:'.length) : cleaned;
    const base = normalized.split('/')[0] ?? normalized;

    if (base === 'fs') {
      hints.add(
        'fs -> PO_FS_CONTRACT (FileSystem Result API or createStandardFileSystem stdlib-compatible adapter); use purpose-built PoGuardedFiles, PoConfinedWriteService, PoPrivateDocuments, or PoAttachmentFiles for security-sensitive storage',
      );
    } else if (base === 'path') {
      hints.add('path -> injected Effect Path.Path from effect with admitted session/workspace cwd');
    } else if (base === 'child_process') {
      hints.add(
        'child_process -> PO_SHELL_CONTRACT (Shell.exec purpose-built command/result contract, not a child_process drop-in) or HostRuntime.spawnProcess',
      );
    } else if (base === 'os' || base === 'process' || cleaned.startsWith('process.')) {
      hints.add(
        'os/process -> admitted HostRuntime.homeDirectory, temporaryDirectory, and environment or an injected host process service',
      );
    } else if (base === 'crypto') {
      hints.add('crypto -> Effect Digest.Digest from effect/crypto or Web Crypto (globalThis.crypto)');
    } else if (base === 'buffer' || base === 'Buffer' || base === 'string_decoder') {
      hints.add('buffer/string_decoder -> Uint8Array and TextEncoder/TextDecoder');
    } else if (['url', 'querystring', 'punycode'].includes(base)) {
      hints.add('URL and URLSearchParams');
    } else if (['stream', 'zlib'].includes(base) || base.startsWith('_stream_')) {
      hints.add('Web Streams, CompressionStream/DecompressionStream, or Effect Stream');
    } else if (['http', 'http2', 'https'].includes(base) || base.startsWith('_http_')) {
      hints.add('fetch and Request/Response or an injected HTTP server');
    } else if (['net', 'tls', 'dgram', 'dns'].includes(base) || base.startsWith('_tls_')) {
      hints.add('Effect DI for host sockets, TLS or DNS resolution');
    } else if (['timers', 'setImmediate', 'clearImmediate'].includes(base)) {
      hints.add('Effect.sleep, Effect.yieldNow or a scoped fiber');
    } else if (['worker_threads', 'cluster'].includes(base)) {
      hints.add('Effect DI for worker creation or Web Workers');
    } else if (base === 'sqlite') {
      hints.add('Effect DI for po/db namespaces instead of a SQLite driver');
    } else if (['async_hooks', 'domain'].includes(base)) {
      hints.add('Effect Context and fiber-local state');
    } else if (base === 'events') {
      hints.add('EventTarget or Effect PubSub');
    } else if (['tty', 'readline', 'repl'].includes(base)) {
      hints.add('Effect DI for terminal input and output');
    } else if (['console', 'diagnostics_channel', 'trace_events', 'inspector'].includes(base)) {
      hints.add('Effect.log and host-owned observability');
    } else if (['perf_hooks', 'v8'].includes(base)) {
      hints.add('performance.now or injected runtime metrics');
    } else if (['module', 'vm', 'wasi', 'sea', '__dirname', '__filename'].includes(base)) {
      hints.add('import.meta.url for module URLs or Effect DI for host loading and execution');
    } else if (['assert', 'test'].includes(base)) {
      hints.add('Effect.fail for runtime errors; keep test assertions in tests');
    } else if (['constants', 'sys', 'util', 'global'].includes(base)) {
      hints.add('standard JavaScript APIs or injected platform-specific utilities and constants');
    } else {
      hasUnmapped = true;
    }
  }

  if (hints.size === 0 || hasUnmapped) {
    hints.add(
      'Effect DI: PO_FS_CONTRACT, Path.Path from effect, Digest.Digest from effect/crypto or Web Crypto, PO_SHELL_CONTRACT, and admitted HostRuntime homeDirectory/environment',
    );
  }

  return [...hints].join('; ');
}
