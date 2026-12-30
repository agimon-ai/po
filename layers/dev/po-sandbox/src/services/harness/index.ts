import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { EngineProcessRunner, SandboxEngine } from '../../types/sandboxHarness';

const ENGINE_ENV = 'PO_SANDBOX_ENGINE';
// Every entry takes docker's run syntax, which is what the plans emit.
const ENGINES: SandboxEngine[] = ['docker', 'podman', 'nerdctl', 'finch'];
const DOCKERFILE_NAME = 'Dockerfile';

export async function detectEngine(
  runner: EngineProcessRunner,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<SandboxEngine> {
  const configured = environment[ENGINE_ENV]?.trim();
  if (configured) {
    if ((ENGINES as string[]).includes(configured)) return configured as SandboxEngine;
    throw new Error(`${ENGINE_ENV} must be one of: ${ENGINES.join(', ')}.`);
  }
  for (const engine of ENGINES) {
    const probe = await runner.capture(engine, ['--version']);
    if (probe?.exitCode === 0) return engine;
  }
  throw new Error(`No container engine found. Install one of ${ENGINES.join(', ')}, or set ${ENGINE_ENV}.`);
}

/**
 * Builds the image if the engine does not already have it.
 *
 * Takes its definition rather than assuming one, so the caller chooses the
 * image it launches. The tag already carries a digest of the definition, so a changed
 * Dockerfile misses the inspect and rebuilds.
 */
export async function ensureImage(
  path: Path.Path,
  fs: FileSystem,
  runner: EngineProcessRunner,
  engine: SandboxEngine,
  version: string,
  onProgress: ((message: string) => void) | undefined,
  definition: { tag: string; dockerfile: string; files?: Readonly<Record<string, string>> },
): Promise<string> {
  const tag = definition.tag;
  const inspected = await runner.capture(engine, ['image', 'inspect', tag]);
  if (inspected?.exitCode === 0) return tag;

  onProgress?.(`building ${tag} (first run for this Po version)`);
  const created = await fs.createTempDir('po-sandbox-build-', BACKGROUND_CONTEXT);
  if (!created.ok) throw created.error;
  const context = created.value;
  try {
    const dockerfile = await fs.writeFile(
      path.join(context, DOCKERFILE_NAME),
      definition.dockerfile,
      BACKGROUND_CONTEXT,
    );
    if (!dockerfile.ok) throw dockerfile.error;
    for (const [name, contents] of Object.entries(definition.files ?? {})) {
      const written = await fs.writeFile(path.join(context, name), contents, BACKGROUND_CONTEXT);
      if (!written.ok) throw written.error;
    }
    const exitCode = await runner.run(engine, ['build', '-t', tag, '--build-arg', `PO_VERSION=${version}`, context]);
    if (exitCode !== 0) throw new Error(`Building the ${tag} image failed with exit code ${exitCode}.`);
  } finally {
    await fs.remove(context, { recursive: true, force: true }, BACKGROUND_CONTEXT);
  }
  return tag;
}
