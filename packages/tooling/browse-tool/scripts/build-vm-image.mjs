import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(scriptDir, '..');
const configPath = path.join(packageRoot, 'src', 'config', 'chrome-for-testing.json');
const dockerfilePath = path.join(packageRoot, 'docker', 'chrome-for-testing.Dockerfile');
const dockerContext = path.join(packageRoot, 'docker');
const config = JSON.parse(readFileSync(configPath, 'utf8'));

const result = spawnSync(
  'docker',
  [
    'build',
    '--platform',
    config.dockerPlatform,
    '-t',
    config.dockerImage,
    '-f',
    dockerfilePath,
    '--build-arg',
    `CFT_VERSION=${config.version}`,
    dockerContext,
  ],
  {
    cwd: packageRoot,
    stdio: 'inherit',
  },
);

if (typeof result.status === 'number') {
  process.exit(result.status);
}

process.exit(1);
