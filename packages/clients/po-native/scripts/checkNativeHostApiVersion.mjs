// Checks Native Host API SemVer governance against a git base ref.
// Usage: node packages/clients/po-native/scripts/checkNativeHostApiVersion.mjs [--base <ref>] [--bundles <native-build/plugins>]
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

export const NATIVE_HOST_CONSTANTS_PATH = 'packages/core/po-core/src/constants/nativeHost.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const VERSION_EXPORT_PATTERN = /export const NATIVE_HOST_API_VERSION\s*=\s*['"]([^'"]+)['"]/u;

export function parseStrictSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER_PATTERN.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(left, right) {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}

export function extractNativeHostApiVersion(source) {
  const match = VERSION_EXPORT_PATTERN.exec(source);
  return match ? match[1] : null;
}

function extractStringArray(source, exportName) {
  const pattern = new RegExp(`export const ${exportName}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*as const`, 'u');
  const match = pattern.exec(source);
  if (!match) return null;
  return [...match[1].matchAll(/['"]([^'"]+)['"]/gu)].map((entry) => entry[1]);
}

export function extractHostModuleIds(source) {
  const bare = extractStringArray(source, 'NATIVE_HOST_MODULES');
  const unistyles = extractStringArray(source, 'NATIVE_UNISTYLES_COMPONENTS');
  if (!bare || !unistyles) return null;
  return [...bare, ...unistyles.map((name) => `react-native-unistyles/components/native/${name}`)];
}

export function isGuardedNativeHostPath(filePath) {
  const normalized = filePath.replaceAll('\\', '/');
  return (
    normalized === NATIVE_HOST_CONSTANTS_PATH ||
    normalized.startsWith('packages/clients/po-native/src/services/hostModules/') ||
    /^packages\/clients\/po-native\/modules\/po-[^/]+\//u.test(normalized)
  );
}

export function evaluateNativeHostApiVersion({ changedFiles, baseSource, headSource }) {
  const headRaw = extractNativeHostApiVersion(headSource);
  const headVersion = parseStrictSemver(headRaw);
  if (!headVersion) {
    return {
      ok: false,
      errors: [`Invalid or missing NATIVE_HOST_API_VERSION in ${NATIVE_HOST_CONSTANTS_PATH}: ${String(headRaw)}`],
      warnings: [],
    };
  }

  const guardedFiles = changedFiles.filter(isGuardedNativeHostPath);
  if (guardedFiles.length === 0) {
    return { ok: true, headVersion: headRaw, guardedFiles: [], errors: [], warnings: [] };
  }

  const warnings = [];
  if (
    guardedFiles.some((file) => /^packages\/clients\/po-native\/modules\/po-[^/]+\//u.test(file.replaceAll('\\', '/')))
  ) {
    warnings.push(
      'Native Swift/Expo module files changed. Confirm minor vs. major classification during human code review.',
    );
  }

  if (baseSource === null || baseSource === undefined) {
    return { ok: true, headVersion: headRaw, guardedFiles, errors: [], warnings };
  }

  const baseRaw = extractNativeHostApiVersion(baseSource);
  const baseVersion = parseStrictSemver(baseRaw);
  if (!baseVersion) {
    // Base ref predates NATIVE_HOST_API_VERSION introduction.
    return { ok: true, headVersion: headRaw, guardedFiles, errors: [], warnings };
  }

  const errors = [];
  if (compareSemver(headVersion, baseVersion) <= 0) {
    errors.push(
      `Guarded native host API files changed (${guardedFiles.join(', ')}) without bumping NATIVE_HOST_API_VERSION (base: ${baseRaw}, head: ${headRaw}).`,
    );
  }

  const baseModules = extractHostModuleIds(baseSource);
  const headModules = extractHostModuleIds(headSource);
  if (baseModules && headModules) {
    const headSet = new Set(headModules);
    const removed = baseModules.filter((id) => !headSet.has(id));
    if (removed.length > 0 && headVersion[0] <= baseVersion[0]) {
      errors.push(
        `Removed entries from NATIVE_HOST_MODULE_IDS (${removed.join(', ')}) without a major NATIVE_HOST_API_VERSION bump (base: ${baseRaw}, head: ${headRaw}).`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    baseVersion: baseRaw,
    headVersion: headRaw,
    guardedFiles,
    errors,
    warnings,
  };
}

// Parse generated code without evaluating plugin or UI code in the checker process.
export function checkBundle(source, name, allowed) {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  if (file.parseDiagnostics.length || !file.statements.length) throw new Error(`${name}: invalid or empty bundle`);
  // The builder emits a requirements IIFE before the CommonJS body.
  const generatedLookups = new Set();
  for (const statement of file.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) continue;
    const call = statement.expression;
    if (!call.getText(file).startsWith('(function(requirements) {')) continue;
    const requirements = JSON.parse(call.arguments[0].getText(file));
    for (const [id] of requirements) {
      if (!allowed.has(id)) throw new Error(`${name}: unsupported host import ${id}`);
    }
    const lookup = 'try { value = require(id); } catch (cause) { fail(id, null); }';
    const offset = call.getText(file).indexOf(lookup);
    if (offset >= 0) generatedLookups.add(call.getStart(file) + offset + lookup.indexOf('require(id)'));
  }
  function visit(node) {
    if (
      ts.isImportDeclaration(node) ||
      node.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isExportDeclaration(node) && node.moduleSpecifier)
    )
      throw new Error(`${name}: expected CommonJS`);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      if (generatedLookups.has(node.getStart(file))) return;
      const [id] = node.arguments;
      if (node.arguments.length !== 1 || !ts.isStringLiteral(id) || !allowed.has(id.text)) {
        throw new Error(`${name}: unsupported host import ${node.getText(file)}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

function checkBuild(cwd, directory, constants) {
  const ids = extractHostModuleIds(constants);
  if (!ids) throw new Error('Missing native module list');
  const allowed = new Set(ids);
  const filename = path.join(cwd, 'packages/clients/po-native/src/services/hostModules/index.ts');
  const file = ts.createSourceFile(filename, readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest);
  const keys = new Set();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        declaration.name.getText(file) !== 'modules' ||
        !declaration.initializer ||
        !ts.isObjectLiteralExpression(declaration.initializer)
      )
        continue;
      for (const property of declaration.initializer.properties) {
        if (!ts.isPropertyAssignment(property) || !allowed.has(property.name.text) || keys.has(property.name.text)) {
          throw new Error(`Unexpected host binding: ${property.getText(file)}`);
        }
        keys.add(property.name.text);
      }
    }
  }
  for (const id of allowed) if (!keys.has(id)) throw new Error(`Missing host binding: ${id}`);
  const names = readdirSync(directory).filter((name) => name.endsWith('.js'));
  if (!names.includes('ui.js') || names.length < 2) throw new Error('Expected ui.js and generated plugins');
  for (const name of names) checkBundle(readFileSync(path.join(directory, name), 'utf8'), name, allowed);
  console.log(`Checked ui.js and ${names.length - 1} plugins against ${keys.size} host bindings.`);
}

function runGit(args, cwd = REPO_ROOT) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export function runCli(argv = process.argv.slice(2), cwd = REPO_ROOT) {
  const baseFlagIndex = argv.indexOf('--base');
  const baseRef = baseFlagIndex >= 0 && argv[baseFlagIndex + 1] ? argv[baseFlagIndex + 1] : 'HEAD~1';
  const headSource = readFileSync(path.join(cwd, NATIVE_HOST_CONSTANTS_PATH), 'utf8');

  const verifyBase = runGit(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], cwd);
  if (verifyBase.status !== 0) {
    console.error(`Error: Base ref ${baseRef} could not be resolved to a commit in git.`);
    return 1;
  }

  const diff = runGit(['diff', '--name-only', `${baseRef}...HEAD`], cwd);
  if (diff.status !== 0) {
    console.error(`Error: git diff against base ref ${baseRef} failed: ${diff.stderr.trim() || diff.status}`);
    return 1;
  }
  const changedFiles = diff.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const baseExists = runGit(['cat-file', '-e', `${baseRef}:${NATIVE_HOST_CONSTANTS_PATH}`], cwd);
  let baseSource = null;
  if (baseExists.status === 0) {
    const baseShow = runGit(['show', `${baseRef}:${NATIVE_HOST_CONSTANTS_PATH}`], cwd);
    if (baseShow.status !== 0) {
      console.error(
        `Error: Failed reading ${NATIVE_HOST_CONSTANTS_PATH} at base ref ${baseRef}: ${baseShow.stderr.trim() || baseShow.status}`,
      );
      return 1;
    }
    baseSource = baseShow.stdout;
  }

  const result = evaluateNativeHostApiVersion({ changedFiles, baseSource, headSource });
  for (const warning of result.warnings) console.warn(`Warning: ${warning}`);
  if (!result.ok) {
    for (const error of result.errors) console.error(`Error: ${error}`);
    return 1;
  }
  const index = argv.indexOf('--bundles');
  if (index >= 0) {
    try {
      checkBuild(cwd, path.resolve(cwd, argv[index + 1]), headSource);
    } catch (error) {
      console.error(String(error));
      return 1;
    }
  }
  console.log(
    `Native Host API version check passed (NATIVE_HOST_API_VERSION=${result.headVersion}, guarded changes=${result.guardedFiles.length}).`,
  );
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = runCli();
}
