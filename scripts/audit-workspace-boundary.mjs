export const runnerNativePackages = new Set([
  '@agimon-ai/po-runner-rmux-darwin-arm64',
  '@agimon-ai/po-runner-rmux-darwin-x64',
  '@agimon-ai/po-runner-rmux-linux-arm64',
  '@agimon-ai/po-runner-rmux-linux-x64',
  '@agimon-ai/po-runner-rtk-darwin-arm64',
  '@agimon-ai/po-runner-rtk-darwin-x64',
  '@agimon-ai/po-runner-rtk-linux-arm64',
  '@agimon-ai/po-runner-rtk-linux-x64',
]);

// Clients bundle these exact templates so offline and pre-pairing screens render without a host composition.
export const bundledClientTemplates = new Map([
  ['@agimon-ai/po-native', new Set(['@agimon-ai/po-template-advanced', '@agimon-ai/po-template-elegant'])],
  [
    '@agimon-ai/po-web',
    new Set(['@agimon-ai/po-template-advanced', '@agimon-ai/po-template-desktop', '@agimon-ai/po-template-elegant']),
  ],
]);

export function selectableDependencyAllowed(owner, target) {
  if (owner === '@agimon-ai/po-runner' && runnerNativePackages.has(target)) return true;
  return bundledClientTemplates.get(owner)?.has(target) ?? false;
}

// The kit ships the Cloudflare worker as source, so its users must install the selectable packages and the
// web client that worker composes. Only its package.json dependencies are exempt; its source imports keep the
// normal rule.
export const sourceShippedKits = new Set(['@agimon-ai/po-cloudflare-kit']);

function kitManifestDependency(ownerRecord, targetRecord, source) {
  return (
    sourceShippedKits.has(ownerRecord.manifest.name) &&
    (targetRecord.kind === 'selectable' || targetRecord.manifest.name === '@agimon-ai/po-web') &&
    source === 'dependencies in package.json'
  );
}

// The Po Desktop build tool copies these installed packages into the runtime it stages. Only its package.json
// dependencies are exempt; its source imports keep the normal rule.
export const stagedRuntimePackages = new Map([
  ['@agimon-ai/po-runtime-bundle', new Set(['@agimon-ai/po-runner', '@agimon-ai/po-web'])],
]);

function stagedManifestDependency(ownerRecord, targetRecord, source) {
  return (
    source === 'dependencies in package.json' &&
    (stagedRuntimePackages.get(ownerRecord.manifest.name)?.has(targetRecord.manifest.name) ?? false)
  );
}

// The package people install brings the CLI and the web client together, so neither has to depend on the other.
// Only its package.json dependencies are exempt; it has no other source than its bin shims.
export const umbrellaPackages = new Map([['@agimon-ai/po', new Set(['@agimon-ai/po-web'])]]);

function umbrellaManifestDependency(ownerRecord, targetRecord, source) {
  return (
    source === 'dependencies in package.json' &&
    (umbrellaPackages.get(ownerRecord.manifest.name)?.has(targetRecord.manifest.name) ?? false)
  );
}

export function declaresOptional(manifest, name) {
  return manifest.peerDependencies?.[name] !== undefined && manifest.peerDependenciesMeta?.[name]?.optional === true;
}

// Foundation packages under packages/utils are shared utilities and prebuilt
// native payloads. They are never selected on their own, so any package may
// depend on one without making itself indispensable.
// A selectable package is reachable only as an optional peer, imported type-only or
// through a literal import(), so its dependents still load when it is absent.
export function assertDispensableEdge(ownerRecord, targetRecord, source, optionalUse = false) {
  if (ownerRecord.manifest.name === targetRecord.manifest.name || targetRecord.kind === 'core') return;
  if (targetRecord.kind === 'foundation') return;
  if (ownerRecord.kind === 'client' && targetRecord.kind === 'client') return;
  if (selectableDependencyAllowed(ownerRecord.manifest.name, targetRecord.manifest.name)) return;
  if (kitManifestDependency(ownerRecord, targetRecord, source)) return;
  if (stagedManifestDependency(ownerRecord, targetRecord, source)) return;
  if (umbrellaManifestDependency(ownerRecord, targetRecord, source)) return;
  if (ownerRecord.kind !== 'core' && targetRecord.kind === 'selectable' && optionalUse) {
    if (!declaresOptional(ownerRecord.manifest, targetRecord.manifest.name)) {
      throw new Error(
        `${ownerRecord.manifest.name} uses ${targetRecord.manifest.name} through ${source} but does not declare it as an optional peer dependency`,
      );
    }
    return;
  }
  if (ownerRecord.kind === 'core') {
    throw new Error(
      `${ownerRecord.manifest.name} must not depend on ${targetRecord.kind} package ${targetRecord.manifest.name} through ${source}`,
    );
  }
  throw new Error(
    `${ownerRecord.manifest.name} must collaborate with ${targetRecord.kind} package ${targetRecord.manifest.name} through shared contracts, not ${source}`,
  );
}
