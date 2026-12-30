import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The same pinned commit as packages/utils/po-runtime-bundle/scripts/downloadTailcat.mjs; bump both together.
const COMMIT = 'b9491c13c63925af4119aca70bd21b1691ff3d5b';

const moduleIos = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../modules/po-tailcat/ios');
const stamp = path.join(moduleIos, 'VERSION');
const xcframework = path.join(moduleIos, 'CTailcat.xcframework');
const sources = path.join(moduleIos, 'TailcatKit');
const tailcatLicense = path.join(moduleIos, 'TAILCAT-LICENSE');

function digestTree(root) {
  const hash = createHash('sha256');
  const walk = (directory) => {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      if (fs.statSync(file).isDirectory()) walk(file);
      else hash.update(path.relative(root, file)).update('\0').update(fs.readFileSync(file)).update('\0');
    }
  };
  walk(root);
  return hash.digest('hex');
}

function stagedDigest() {
  return `${digestTree(xcframework)} ${digestTree(sources)}`;
}

/**
 * The staged framework and TailcatKit sources are gitignored. A rerun verifies the SHA-256 recorded when they
 * were built from the pinned commit, so a swapped or partial copy fails instead of linking into the app.
 */
if (fs.existsSync(stamp)) {
  const [commit, digest] = fs.readFileSync(stamp, 'utf8').trim().split('\n');
  if (commit !== COMMIT) {
    fs.rmSync(stamp);
  } else if (
    !fs.existsSync(xcframework) ||
    !fs.existsSync(sources) ||
    !fs.existsSync(tailcatLicense) ||
    stagedDigest() !== digest
  ) {
    throw new Error(`${moduleIos} does not match its recorded SHA-256. Delete ${stamp} to rebuild it.`);
  } else {
    console.log(`[po-native] CTailcat.xcframework ${COMMIT.slice(0, 12)} verified`);
    process.exit(0);
  }
}

const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tailcat-ios-'));
try {
  const run = (command, args, cwd = checkout, env = process.env) =>
    execFileSync(command, args, { cwd, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'inherit'] }).trim();
  run('git', ['init', '--quiet']);
  run('git', ['fetch', '--quiet', '--depth=1', 'https://github.com/tailscale/tailcat.git', COMMIT]);
  run('git', ['checkout', '--quiet', 'FETCH_HEAD']);
  const head = run('git', ['rev-parse', 'HEAD']);
  if (head !== COMMIT) throw new Error(`tailcat checkout is ${head}, expected ${COMMIT}`);
  const swift = path.join(checkout, 'swift');
  try {
    // Device and simulator only; the macOS slice is not shipped in the app.
    run('make', ['ios', 'ios-sim'], swift, { ...process.env, GOFLAGS: '-mod=readonly -trimpath -buildvcs=false' });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Building CTailcat.xcframework needs make, Go and Xcode on PATH.');
    throw error;
  }
  const build = path.join(swift, 'build');
  fs.mkdirSync(path.join(build, 'include'), { recursive: true });
  fs.copyFileSync(path.join(checkout, 'cmd/libtailcat/tailcat.h'), path.join(build, 'include/tailcat.h'));
  fs.copyFileSync(path.join(swift, 'include/module.modulemap'), path.join(build, 'include/module.modulemap'));
  fs.rmSync(xcframework, { recursive: true, force: true });
  fs.rmSync(sources, { recursive: true, force: true });
  fs.mkdirSync(moduleIos, { recursive: true });
  // CocoaPods refuses a vendored xcframework whose slices name their library differently.
  const slice = (name) => {
    const directory = path.join(build, name);
    fs.mkdirSync(directory, { recursive: true });
    fs.copyFileSync(path.join(build, `libtailcat_${name}.a`), path.join(directory, 'libtailcat.a'));
    return path.join(directory, 'libtailcat.a');
  };
  run('xcodebuild', [
    '-create-xcframework',
    '-library',
    slice('ios'),
    '-headers',
    path.join(build, 'include'),
    '-library',
    slice('iossim'),
    '-headers',
    path.join(build, 'include'),
    '-output',
    xcframework,
  ]);
  fs.cpSync(path.join(swift, 'Sources/TailcatKit'), sources, { recursive: true });
  fs.copyFileSync(path.join(checkout, 'LICENSE'), tailcatLicense);
  fs.copyFileSync(path.join(checkout, 'LICENSE'), path.join(moduleIos, 'LICENSE'));
  fs.writeFileSync(stamp, `${COMMIT}\n${stagedDigest()}\n`);
  console.log(`[po-native] built CTailcat.xcframework from tailcat ${COMMIT.slice(0, 12)}`);
} finally {
  fs.rmSync(checkout, { recursive: true, force: true });
}
