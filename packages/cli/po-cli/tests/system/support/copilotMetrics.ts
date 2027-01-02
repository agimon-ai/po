import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, realpathSync, statSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { getHeapSnapshot, getHeapStatistics } from 'node:v8';

import { initializeRuntimeEnvironment } from '@agimon-ai/po-host-node/runtimeEnvironment';

export function requireTestEnvironment(name: string | undefined) {
  if (name !== 'test') throw new Error('Performance trials require --environment test (PROBE_ENVIRONMENT=test)');
}

// Each trial uses a disposable detached worktree. Never seed from the caller's home or
// reuse another trial's credentials, manifests, databases, package publications or ports.
export function trialEnvironment(root: string) {
  requireTestEnvironment(process.env.PROBE_ENVIRONMENT);
  if (process.env.PO_ENVIRONMENT !== undefined) requireTestEnvironment(process.env.PO_ENVIRONMENT);
  const checkout = realpathSync(resolve('../../..'));
  const home = join(checkout, '.po/test');
  if (
    !checkout.startsWith(realpathSync(tmpdir()) + sep) ||
    !statSync(join(checkout, '.git')).isFile() ||
    realpathSync(home) !== home ||
    readdirSync(home).join() !== 'presets.yaml' ||
    realpathSync(join(home, 'presets.yaml')) !== join(home, 'presets.yaml')
  ) {
    throw new Error('Use an isolated temporary worktree with a pristine .po/test');
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd: checkout, maxBuffer: 64 * 1024 * 1024 });
  if (git('rev-parse', '--abbrev-ref', 'HEAD').toString().trim() !== 'HEAD')
    throw new Error('Expected detached worktree');
  const revision = git('rev-parse', 'HEAD').toString().trim();
  const diff = createHash('sha256')
    .update(git('diff', '--binary', 'HEAD'))
    .digest('hex');
  const env: NodeJS.ProcessEnv = { HOME: root, USERPROFILE: root, PO_AUTO_SYNC: '0', PATH: process.env.PATH };
  const selected = initializeRuntimeEnvironment(import.meta.url, {
    env,
    cwd: checkout,
    argv: ['node', 'po', '--environment', 'test'],
  });
  if (selected?.home !== home || env.PO_HOME !== home || env.PO_ENVIRONMENT !== 'test')
    throw new Error('Unexpected checkout');
  process.stdout.write(
    JSON.stringify({ revision, diff, checkout, home, pid: process.pid, node: process.version }) + '\n',
  );
  return env;
}

// getrusage is an OS high-water mark, including synchronous work between JS ticks.
// A previous high-water mark can mask a smaller window; never treat that as a zero delta.
export function stageMemory() {
  return {
    ...sampleMemory(),
    highWaterRss: process.resourceUsage().maxRSS * 1024,
    v8Physical: getHeapStatistics().total_physical_size,
  };
}

// Calibrate in fresh children so an earlier trial's maxRSS cannot mask the control.
export function calibratePeak(bytes: number) {
  const source =
    'const start=process.resourceUsage().maxRSS;const data=Buffer.alloc(Number(process.argv[1]),1);' +
    'const peak=process.resourceUsage().maxRSS;process.stdout.write(JSON.stringify({bytes:data.length,delta:(peak-start)*1024}))';
  return JSON.parse(execFileSync(process.execPath, ['-e', source, String(bytes)], { encoding: 'utf8' })) as {
    bytes: number;
    delta: number;
  };
}

export async function allocationProfile(kind: 'live' | 'all') {
  const session = new Session();
  session.connect();
  const samplingInterval = kind === 'live' ? 32768 : 131072;
  await session.post('HeapProfiler.startSampling', {
    samplingInterval,
    includeObjectsCollectedByMajorGC: kind === 'all',
    includeObjectsCollectedByMinorGC: kind === 'all',
  });
  return async () => {
    try {
      const { profile } = await session.post('HeapProfiler.stopSampling');
      const totals = new Map<string, number>();
      // Keep the original leaf totals and attribute shared primitives to their callers separately.
      const callers = new Map<string, number>();
      const stack = [{ node: profile.head, caller: '' }];
      for (let item = stack.pop(); item; item = stack.pop()) {
        const { node, caller } = item;
        const { url, lineNumber, functionName } = node.callFrame;
        const frame = [url.split('/').pop(), lineNumber + 1, functionName].join(':');
        totals.set(frame, (totals.get(frame) ?? 0) + node.selfSize);
        if (node.selfSize && caller) {
          const key = frame + ' <- ' + caller;
          callers.set(key, (callers.get(key) ?? 0) + node.selfSize);
        }
        if (node.children) {
          const parent = url && !url.startsWith('node:') ? frame : caller;
          for (const child of node.children) stack.push({ node: child, caller: parent });
        }
      }
      const frames = [...totals].sort((a, b) => b[1] - a[1]);
      return {
        kind,
        samplingInterval,
        samples: 'samples' in profile && Array.isArray(profile.samples) ? profile.samples.length : undefined,
        bytes: frames.reduce((sum, row) => sum + row[1], 0),
        callers: [...callers].sort((a, b) => b[1] - a[1]).slice(0, 40),
        frames: frames.filter(
          ([key], i) =>
            i < 60 ||
            /wrap|project|publish|executionContext|recordEvent|recordDebug|recordRefresh|onSelectionStep|onPackageSettled|recordLookup|sanitize/i.test(
              key,
            ),
        ),
      };
    } finally {
      session.disconnect();
    }
  };
}
// RSS is process-wide, not incremental private footprint. ArrayBuffers are already
// included in external. This subtotal does not account for native SQLite memory.
export function sampleMemory() {
  const { heapUsed, external, arrayBuffers, rss } = process.memoryUsage();
  return { heapUsed, external, arrayBuffers, rss, heapPlusExternal: heapUsed + external };
}

export type MemorySample = ReturnType<typeof sampleMemory>;

function sorted(values: readonly number[]) {
  if (!values.every(Number.isFinite)) throw new Error('Non-finite benchmark measurement');
  return [...values].sort((a, b) => a - b);
}

export function p95(values: readonly number[]): number | null {
  return sorted(values)[Math.ceil(values.length * 0.95) - 1] ?? null;
}

function median(values: readonly number[]) {
  if (!values.length) throw new Error('Missing benchmark measurements');
  const middle = Math.floor(values.length / 2);
  return (values[middle] + values[Math.floor((values.length - 1) / 2)]) / 2;
}

// Theil-Sen slope within one process, scenario and lifecycle point. The shared
// host intercept cancels, including when cohorts are measured out of order.
export function slope(points: readonly { sessions: number; bytes: number }[]): number {
  const slopes: number[] = [];
  for (const [i, a] of points.entries()) {
    for (const b of points.slice(i + 1)) {
      const count = b.sessions - a.sessions;
      if (count) slopes.push((b.bytes - a.bytes) / count / 1_000_000);
    }
  }
  return median(sorted(slopes));
}

// Resample independent processes, not individual cohorts or repeated cycles.
// Deterministic percentile bootstrap; with five processes the interval is coarse.
export function summarizeSlopes(values: readonly number[]) {
  const samples = sorted(values);
  const center = median(samples);
  if (samples.length < 5) return { median: center, ci95: null };
  let seed = 42;
  const estimates = Array.from({ length: 10_000 }, () => {
    const draw = samples.map(() => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return samples[Math.floor((seed / 2 ** 32) * samples.length)];
    });
    return median(sorted(draw));
  }).sort((a, b) => a - b);
  return { median: center, ci95: [estimates[249], estimates[9749]] as const };
}

interface Snapshot {
  snapshot: {
    node_count: number;
    meta: { node_fields: string[]; edge_fields: string[]; node_types: [string[]]; edge_types: [string[]] };
  };
  nodes: number[];
  edges: number[];
  strings: string[];
}

// The complete snapshot exceeds V8's string limit at 30 sessions. Decode only the
// individual tables used here, using V8's newline-delimited top-level keys.
async function readSnapshot(): Promise<Snapshot> {
  const data = await buffer(getHeapSnapshot());
  const table = (name: string, next?: string) => {
    const key = '"' + name + '":';
    const start = data.indexOf(key);
    const end = next ? data.indexOf(',\n"' + next + '":', start) : data.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('Missing V8 table: ' + name);
    return JSON.parse(data.toString('utf8', start + key.length, end));
  };
  return {
    snapshot: table('snapshot', 'nodes'),
    nodes: table('nodes', 'edges'),
    edges: table('edges', 'trace_function_infos'),
    strings: table('strings'),
  };
}
// Run in a separate attribution trial: snapshot creation and parsing can cost
// several times the live heap. Never persist the snapshot or emit string contents.
// Rows are nested retained sizes on V8's non-weak graph, not additive allocations.
export async function heapDominators() {
  const { snapshot, nodes, edges, strings } = await readSnapshot();
  const { meta, node_count: count } = snapshot;
  const width = meta.node_fields.length;
  const stride = meta.edge_fields.length;
  if (
    meta.node_fields.slice(0, 5).join() !== 'type,name,id,self_size,edge_count' ||
    meta.edge_fields.join() !== 'type,name_or_index,to_node'
  ) {
    throw new Error('Unexpected V8 snapshot layout');
  }
  const weak = meta.edge_types[0].indexOf('weak');
  const cursor = new Uint32Array(count + 1);
  for (let i = 0; i < count; i++) cursor[i + 1] = cursor[i] + nodes[i * width + 4] * stride;
  if (process.env.PROBE_RETAINERS) {
    const queue = new Uint32Array(count);
    const parent = new Uint32Array(count);
    const via = new Uint32Array(count);
    let size = 1;
    for (let i = 0; i < size; i++) {
      const n = queue[i];
      for (let e = cursor[n]; e < cursor[n + 1]; e += stride) {
        if (edges[e] === weak) continue;
        const name = strings[edges[e + 1]];
        if (name === 'poMemoryProbeMarker' && meta.edge_types[0][edges[e]] === 'property') {
          const path = [];
          for (let p = n; p; p = parent[p])
            path.push([strings[nodes[p * width + 1]].slice(0, 40), strings[edges[via[p] + 1]]?.slice(0, 50)]);
          process.stdout.write(`Retainers ${JSON.stringify(path)}\n`);
        }
        const c = edges[e + 2] / width;
        if (!c || via[c] || name?.includes('part of key')) continue;
        parent[c] = n;
        via[c] = e;
        queue[size++] = c;
      }
    }
  }
  const end = cursor.slice(1);
  const parents: number[][] = [];
  const order: number[] = [];
  const stack = [0];
  parents[0] = [];
  while (stack.length) {
    const node = stack[stack.length - 1];
    const edge = cursor[node];
    if (edge === end[node]) {
      order.push(node);
      stack.pop();
      continue;
    }
    cursor[node] += stride;
    if (edges[edge] === weak) continue;
    const child = edges[edge + 2] / width;
    if (!parents[child]) {
      parents[child] = [];
      stack.push(child);
    }
    parents[child].push(node);
  }

  // Cooper-Harvey-Kennedy: intersect predecessor dominator chains in reverse
  // postorder until stable. Iterative traversal also handles deep Effect stacks.
  const rank = new Uint32Array(count);
  order.forEach((node, i) => {
    rank[node] = i;
  });
  const dom = new Int32Array(count).fill(-1);
  dom[0] = 0;
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = order.length - 2; i >= 0; i--) {
      const node = order[i];
      let common = -1;
      for (let parent of parents[node]) {
        if (dom[parent] === -1) continue;
        if (common === -1) common = parent;
        while (common !== parent) {
          if (rank[common] < rank[parent]) common = dom[common];
          else parent = dom[parent];
        }
      }
      if (dom[node] !== common) {
        dom[node] = common;
        changed = true;
      }
    }
  }
  const retained = new Float64Array(count);
  for (const node of order) {
    retained[node] += nodes[node * width + 3];
    if (node !== 0) retained[dom[node]] += retained[node];
  }
  const type = (node: number) => meta.node_types[0][nodes[node * width]];
  // Individual dominators are dominated by shared modules. Aggregate disjoint self bytes
  // by allocation kind and nearest named dominator to compare repeated small objects.
  const groups = new Map<string, { count: number; bytes: number }>();
  const label = (node: number) => {
    const kind = type(node);
    return kind === 'object' || kind === 'closure' ? kind + ':' + strings[nodes[node * width + 1]] : kind;
  };
  for (const node of order) {
    const key = label(node) + ' <- ' + label(dom[node]);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { count: 0, bytes: 0 }));
    group.count++;
    group.bytes += nodes[node * width + 3];
  }
  const byOwner = [...groups].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 80);
  process.stdout.write(JSON.stringify({ byOwner }) + '\n');
  return order
    .filter((node) => type(node) !== 'synthetic')
    .sort((a, b) => retained[b] - retained[a])
    .slice(0, 30)
    .map((node) => ({
      id: nodes[node * width + 2],
      dominatorId: nodes[dom[node] * width + 2],
      type: type(node),
      name: ['object', 'closure', 'native'].includes(type(node)) ? strings[nodes[node * width + 1]] : undefined,
      selfBytes: nodes[node * width + 3],
      retainedBytes: retained[node],
    }));
}
