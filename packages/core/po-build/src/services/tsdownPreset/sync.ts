import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { writeContentProvenance } from '../contentProvenance';
import { SERVER_GRAPH_FILE } from '../serverGraph';

const MCP_OUTPUT = /^(?:extensions\/mcp(?:-ui)?|.+\.mcp)\.(?:mjs|cjs|d\.mts|d\.cts)(?:\.map)?$/u;

const RUNTIME_IDENTITY_FILE = 'po-runtime-identity.json';

function listFiles(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  const files: string[] = [];
  for (const relative of fs.readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    const absolute = path.join(root, relative);
    if (fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile()) {
      files.push(relative.split(path.sep).join('/'));
    }
  }
  return files;
}

function removeEmptyDirectories(root: string): void {
  if (!fs.existsSync(root)) return;
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path.join(directory, entry.name);
      visit(child);
      if (fs.readdirSync(child).length === 0) fs.rmdirSync(child);
    }
  };
  visit(root);
}

/**
 * Removes stale files from dist that one build owns, so an entry deleted from the source tree does
 * not live on as a stale file (and in the Nx cache). The MCP build removes only its own files;
 * the normal build removes everything else and keeps the MCP files the other build wrote.
 */
function pruneOwnedFiles(dist: string, owner: 'mcp' | 'normal', keep: ReadonlySet<string>): void {
  if (!fs.existsSync(dist)) return;
  for (const relative of listFiles(dist)) {
    if (
      relative === RUNTIME_IDENTITY_FILE ||
      relative === SERVER_GRAPH_FILE ||
      relative.startsWith('worker/') ||
      keep.has(relative)
    )
      continue;
    const isMcp = MCP_OUTPUT.test(relative);
    if (isMcp !== (owner === 'mcp')) continue;
    fs.rmSync(path.join(dist, relative), { force: true });
  }
  removeEmptyDirectories(dist);
}

export function rewriteStageExportPaths(value: unknown, stagePrefix: string): unknown {
  if (typeof value === 'string') {
    return value.startsWith(stagePrefix) ? `./dist/${value.slice(stagePrefix.length)}` : value;
  }
  if (Array.isArray(value)) return value.map((entry) => rewriteStageExportPaths(entry, stagePrefix));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, rewriteStageExportPaths(entry, stagePrefix)]),
    );
  }
  return value;
}

function validateTargets(root: string, owner: 'normal' | 'mcp'): void {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  // A clean split build runs the MCP compiler second. It validates the whole
  // package; the first pass still checks all normal exports and Worker entries.
  const splitMcp =
    owner === 'normal' &&
    fs.existsSync(path.join(root, 'tsdown.mcp.config.ts')) &&
    (manifest.scripts?.build === 'tsdown && tsdown --config tsdown.mcp.config.ts' ||
      (manifest.scripts?.build === 'tsdown && pnpm build:mcp' &&
        manifest.scripts?.['build:mcp'] === 'tsdown --config tsdown.mcp.config.ts'));
  const check = (value: unknown): void => {
    if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) if (key !== 'types') check(item);
    } else if (typeof value === 'string' && !value.includes('*') && /^(?:\.\/)?dist\//u.test(value)) {
      if (!fs.statSync(path.join(root, value), { throwIfNoEntry: false })?.isFile())
        throw new Error(`Declared entry is missing: ${value}`);
    }
  };
  check([
    manifest.main,
    manifest.module,
    manifest.exports,
    manifest.poServer?.dist,
    manifest.poServer?.contracts?.dist,
    manifest.poServer?.migrations?.dist,
    ...Object.values<{ models?: string; migrations?: string }>(manifest.poServer?.migrations?.dialects ?? {}).flatMap(
      ({ models, migrations }) => [models, migrations],
    ),
    manifest.poWeb?.client,
    manifest.poNative?.client,
    splitMcp && manifest.poMcp?.dist === './dist/extensions/mcp.mjs' ? undefined : manifest.poMcp?.dist,
    splitMcp && manifest.poMcp?.ui?.dist === './dist/extensions/mcp-ui.mjs' ? undefined : manifest.poMcp?.ui?.dist,
  ]);
}

/** Publish a complete journal by hard link. Only the next builder can recover an exited writer.
 * The revision rename is the commit point. The rollback files stay private until then. */
export function recoverPublication(root: string) {
  const lock = path.join(root, '.po-publication.lock');
  if (!fs.existsSync(lock)) return;
  const journal = fs.readFileSync(lock, 'utf8');
  const { pid, name } = JSON.parse(journal);
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof name !== 'string' || !/^\.po-package-[a-zA-Z0-9]+$/u.test(name))
    throw new Error('Invalid package publication journal');
  try {
    process.kill(pid, 0);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  const candidate = path.join(root, name);
  if (
    !fs.lstatSync(candidate).isDirectory() ||
    fs.lstatSync(lock).ino !== fs.lstatSync(path.join(candidate, '.journal')).ino
  )
    throw new Error('Invalid package publication owner');
  const recovery = path.join(candidate, '.recovering');
  fs.writeFileSync(recovery, '', { flag: 'wx' });
  if (fs.readFileSync(lock, 'utf8') !== journal) throw new Error('Package publication changed during recovery');
  if (fs.existsSync(path.join(candidate, '.revision'))) rollback(root, candidate);
  fs.unlinkSync(lock);
  fs.rmSync(candidate, { recursive: true, force: true });
}

function rollback(root: string, candidate: string) {
  const live = path.join(root, 'dist');
  const staged = path.join(candidate, 'dist');
  const backup = path.join(candidate, '.previous');
  if (!fs.existsSync(staged)) fs.renameSync(live, staged);
  if (fs.existsSync(backup)) fs.renameSync(backup, live);
  if (!fs.existsSync(path.join(candidate, 'package.json')))
    fs.renameSync(path.join(candidate, '.manifest'), path.join(root, 'package.json'));
}

/** A private package root lets contract imports, graph extraction and provenance see the same bytes.
 * The external fence changes only around the short rename sequence, never during compilation. */
export function packagePublication(root: string, stage: string | undefined, owner: 'normal' | 'mcp', empty: boolean) {
  const live = path.join(root, 'dist');
  const manifest = path.join(root, 'package.json');
  const fence = path.join(root, '.po-publication');
  const revision = () => (fs.existsSync(fence) ? fs.readFileSync(fence, 'utf8') : '');
  let expected = revision();
  const versions = (text: string): Record<string, string> => {
    // Before per-owner revisions, one UUID fenced both normal and MCP builds.
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(text)) {
      return { normal: text, mcp: text };
    }
    return text ? JSON.parse(text) : {};
  };
  let original = fs.readFileSync(manifest, 'utf8');
  let published = false;
  const draft = path.join(root, `.po-manifest-${randomUUID()}.json`);
  return {
    // tsdown computes paths before customExports, but writes legacy fields afterwards.
    redirect(pkg: object) {
      Object.assign(pkg, { packageJsonPath: draft });
    },
    async publish(prepare: (directory: string) => Promise<void>) {
      const candidate = fs.mkdtempSync(path.join(root, '.po-package-'));
      const dist = path.join(candidate, 'dist');
      const next = path.join(candidate, 'package.json');
      const backup = path.join(candidate, '.previous');
      const token = randomUUID();
      const marker = path.join(candidate, '.revision');
      let locked = false;
      const check = () => {
        if (expected !== revision() || original !== fs.readFileSync(manifest, 'utf8'))
          throw new Error('Superseded package build: ' + root);
      };
      try {
        // Independently scheduled MCP builds may start before the normal build completes.
        const current = revision();
        if (owner === 'mcp' && current !== expected && versions(current).mcp === versions(expected).mcp) {
          expected = current;
          original = fs.readFileSync(manifest, 'utf8');
        }
        check();
        const incoming = new Set(stage ? listFiles(stage) : []);
        fs.mkdirSync(dist);
        for (const file of listFiles(live)) {
          if (incoming.has(file)) continue;
          const dest = path.join(dist, file);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.linkSync(path.join(live, file), dest);
        }
        if (!published && (empty || incoming.size)) pruneOwnedFiles(dist, owner, incoming);
        if (stage && incoming.size) {
          // The candidate and stage share a filesystem. Move outputs once instead of copying bytes.
          for (const file of incoming) {
            const destination = path.join(dist, file);
            fs.mkdirSync(path.dirname(destination), { recursive: true });
            fs.renameSync(path.join(stage, file), destination);
          }
        }
        for (const file of fs.readdirSync(root)) {
          if (file === 'package.json' || file === 'dist' || file.startsWith('.')) continue;
          fs.symlinkSync(
            path.resolve(root, file),
            path.join(candidate, file),
            fs.statSync(path.join(root, file)).isDirectory() ? 'dir' : 'file',
          );
        }
        fs.writeFileSync(next, fs.existsSync(draft) ? fs.readFileSync(draft) : original);
        await prepare(candidate);
        validateTargets(candidate, owner);
        writeContentProvenance(candidate);
        const text = fs.readFileSync(next, 'utf8');
        const stamp = JSON.stringify({ ...versions(expected), [owner]: token });
        fs.writeFileSync(marker, stamp);
        const lock = fence + '.lock';
        const journal = path.join(candidate, '.journal');
        fs.writeFileSync(journal, JSON.stringify({ pid: process.pid, name: path.basename(candidate) }));
        fs.writeFileSync(path.join(candidate, '.manifest'), original);
        fs.linkSync(journal, lock);
        locked = true;
        try {
          check();
          if (fs.existsSync(live)) fs.renameSync(live, backup);
          fs.renameSync(dist, live);
          if (text !== original) fs.renameSync(next, manifest);
          fs.renameSync(marker, fence);
          expected = stamp;
          original = text;
          published = true;
        } finally {
          if (fs.existsSync(marker)) rollback(root, candidate);
          fs.unlinkSync(lock);
          locked = false;
        }
      } finally {
        if (!locked) fs.rmSync(candidate, { recursive: true, force: true });
        fs.rmSync(draft, { force: true });
        if (stage) fs.rmSync(stage, { recursive: true, force: true });
      }
    },
  };
}
