#!/usr/bin/env node
// Collect inline English fallbacks into the reference catalog for language packs.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript-parser';

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const repository = path.resolve(packageDirectory, '../../..');
const SKIP = new Set([
  'node_modules',
  'build',
  'dist',
  'release',
  'release-test',
  'generated',
  'tests',
  '__tests__',
  'fixtures',
  '__fixtures__',
  'coverage',
]);
const SOURCE = /\.[cm]?[jt]sx?$/u;
const FIXTURE = /\.(?:test|spec|stories|story|fixture)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/u;
const KEY = /^[a-z][\w-]*(?:\.[\w-]+)+$/u;

function* sources(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* sources(full);
    else if (SOURCE.test(entry.name) && !FIXTURE.test(entry.name)) yield full;
  }
}

// Match host and repository web settings panels, not native declarations.
const SETTINGS_PANEL =
  /^(.*)\/src\/extensions\/(?:\(frontend\)\/setting\/([^/]+)\.panel|workspaces\/\(frontend\)\/repository-settings-panel\/[^/]+)\.web\.tsx$/u;
const DASHBOARD_TILE =
  /^(.*)\/src\/extensions\/(?:workspaces\/)?\(frontend\)\/fill\/[^/]+\.dashboard-tiles\.(web|native)\.tsx$/u;
function propertyValue(object, name) {
  return object.properties.find(
    (property) =>
      ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
      property.name.text === name,
  )?.initializer;
}

export function extractSource(file, source, owner) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const entries = [];
  const invalid = [];
  const normalizedFile = file.replaceAll('\\', '/');
  const route = normalizedFile.match(SETTINGS_PANEL);
  const tile = DASHBOARD_TILE.test(normalizedFile);
  const helpGuides = normalizedFile.endsWith('/(frontend)/fill/_lib/helpGuides.ts');
  const modeDeclarations =
    /(?:^|\/)packages\/modes\/po-[^/]+\/src\/services\/[^/]+Server(?:Session)?\/index\.ts$/u.test(normalizedFile);
  const collectPair = (object, keyName, fallbackName) => {
    const key = propertyValue(object, keyName);
    if (!key || !ts.isStringLiteral(key) || !KEY.test(key.text)) return;
    const fallback = propertyValue(object, fallbackName);
    if (fallback && ts.isStringLiteralLike(fallback)) entries.push([key.text, fallback.text]);
  };
  const collectNotificationMessage = (message) => {
    if (!message) return;
    if (ts.isObjectLiteralExpression(message)) collectPair(message, 'key', 'fallback');
    else if (ts.isConditionalExpression(message)) {
      collectNotificationMessage(message.whenTrue);
      collectNotificationMessage(message.whenFalse);
    }
  };
  if ((route || tile) && owner) {
    // The setting route supplies its kebab-case id, just as po-build's frontend identity does.
    const routeId = route?.[2]?.replace(/([a-z0-9])([A-Z])/gu, '$1-$2').toLowerCase();
    const define = tile
      ? 'defineFill'
      : routeId === undefined
        ? 'defineRepositorySettingsPanel'
        : 'defineSettingsPanel';
    for (const statement of tree.statements) {
      if (!ts.isExportAssignment(statement)) continue;
      const call = statement.expression;
      if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== define) continue;
      const declaration = call.arguments[0];
      if (!declaration || !ts.isObjectLiteralExpression(declaration)) continue;
      if (tile) {
        const id = propertyValue(declaration, 'id');
        const data = propertyValue(declaration, 'data');
        const title = data && ts.isObjectLiteralExpression(data) && propertyValue(data, 'title');
        if (id && ts.isStringLiteralLike(id) && title && ts.isStringLiteralLike(title)) {
          entries.push([`plugin.${owner}.dashboardTiles.${id.text}.label`, title.text]);
        }
        continue;
      }
      const literals = new Map();
      for (const property of declaration.properties) {
        if (!ts.isPropertyAssignment(property) || !ts.isStringLiteralLike(property.initializer)) continue;
        if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) {
          literals.set(property.name.text, property.initializer.text);
        }
      }
      const prefix =
        routeId === undefined
          ? `plugin.${owner}.repositorySettings.panel`
          : `plugin.${owner}.settingsPanels.${literals.get('id') ?? routeId}`;
      for (const field of ['label', 'detail']) {
        if (literals.has(field)) entries.push([`${prefix}.${field}`, literals.get(field)]);
      }
    }
  }
  const pending = [tree];
  while (pending.length > 0) {
    const node = pending.pop();
    if (ts.isCallExpression(node)) {
      const { expression, arguments: args } = node;
      const name = ts.isIdentifier(expression) ? expression.text : undefined;
      const translator = name === 't' || name === 'translate';
      const method = ts.isPropertyAccessExpression(expression) && expression.name.text === 't';
      // The server language service takes the session locale before the key and fallback.
      const localeFirst = method && args.length >= 3 && ts.isStringLiteral(args[1]) && KEY.test(args[1].text);
      const [key, english] = localeFirst ? args.slice(1) : args;
      if (english && (translator || name === 'cliText' || method)) {
        const literalKey = ts.isStringLiteral(key) && KEY.test(key.text);
        if (literalKey && ts.isStringLiteralLike(english)) {
          entries.push([key.text, english.text]);
        } else if (
          literalKey ||
          name === 'cliText' ||
          (translator && (ts.isStringLiteralLike(english) || ts.isTemplateExpression(english)))
        ) {
          // ponytail: fully dynamic t(key, fallback) also serves registry lookups. Enforcing its call sites needs binding analysis.
          const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
          invalid.push(`${file}:${line + 1}: use a literal dotted key and a literal fallback with {placeholders}`);
        }
      }
    } else if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      node.name.text === 'localization' &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const field of ['title', 'body']) collectNotificationMessage(propertyValue(node.initializer, field));
    } else if (ts.isObjectLiteralExpression(node)) {
      if (helpGuides) {
        for (const field of ['label', 'question', 'answer']) collectPair(node, `${field}Key`, field);
      } else if (modeDeclarations) {
        for (const field of ['label', 'description']) collectPair(node, `${field}Key`, field);
      }
    }
    ts.forEachChild(node, (child) => {
      pending.push(child);
    });
  }
  return { entries, invalid };
}

export function extract(roots = ['packages', 'layers'].map((root) => path.join(repository, root))) {
  const messages = new Map();
  const packages = new Map();
  const packageDirectories = new Map();
  function packageDirectoryOf(directory) {
    if (!packageDirectories.has(directory)) {
      const parent = path.dirname(directory);
      packageDirectories.set(
        directory,
        existsSync(path.join(directory, 'package.json'))
          ? directory
          : parent === directory
            ? undefined
            : packageDirectoryOf(parent),
      );
    }
    return packageDirectories.get(directory);
  }
  const conflicts = [];
  const invalid = [];
  for (const root of roots) {
    for (const file of sources(root)) {
      const relative = path.relative(repository, file);
      const normalizedFile = file.replaceAll('\\', '/');
      const route = normalizedFile.match(SETTINGS_PANEL) ?? normalizedFile.match(DASHBOARD_TILE);
      const owner = route
        ? JSON.parse(readFileSync(path.join(route[1], 'package.json'), 'utf8'))[
            file.endsWith('.native.tsx') ? 'poNative' : 'poWeb'
          ]?.pluginId
        : undefined;
      const result = extractSource(relative, readFileSync(file, 'utf8'), owner);
      invalid.push(...result.invalid);
      if (result.entries.length === 0) continue;
      const directory = packageDirectoryOf(path.dirname(path.resolve(file)));
      if (directory === undefined) invalid.push(`${relative}: translated source has no owning package.json`);
      const keys = packages.get(directory) ?? new Map();
      if (directory !== undefined) packages.set(directory, keys);
      for (const [key, value] of result.entries) {
        if (messages.has(key) && messages.get(key) !== value) conflicts.push(`${key} in ${relative}`);
        else messages.set(key, value);
        keys.set(key, value);
      }
    }
  }
  return {
    messages: Object.fromEntries([...messages].sort(([a], [b]) => a.localeCompare(b))),
    conflicts,
    invalid,
    packages,
  };
}

export function checkTranslations(packages) {
  const errors = [];
  const warnings = [];
  const translations = new Map();
  const placeholders = (text) =>
    [...text.matchAll(/\{(\w+)\}/gu)]
      .map(([, name]) => name)
      .sort((a, b) => a.localeCompare(b, 'en'))
      .join(',');
  for (const [directory, english] of packages) {
    const locales = path.join(directory, 'locales');
    const files = existsSync(locales) ? readdirSync(locales).sort() : [];
    const { name = path.relative(repository, directory) } = JSON.parse(
      readFileSync(path.join(directory, 'package.json'), 'utf8'),
    );
    for (const tag of ['vi', 'zh-CN']) {
      if (!files.includes(`${tag}.json`)) errors.push(`${name} ${tag}: missing catalog`);
    }
    for (const file of files) {
      if (!file.endsWith('.json') || file === 'en.json') continue;
      const tag = file.slice(0, -5);
      const label = `${name} ${tag}`;
      let catalog;
      try {
        catalog = JSON.parse(readFileSync(path.join(locales, file), 'utf8'));
      } catch (error) {
        errors.push(`${label}: ${error.message}`);
        continue;
      }
      if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)) {
        errors.push(`${label}: expected a JSON object`);
        continue;
      }
      const seen = translations.get(tag) ?? new Map();
      translations.set(tag, seen);
      for (const key of english.keys()) {
        if (!Object.hasOwn(catalog, key)) {
          (tag === 'zh-CN' || tag === 'vi' ? errors : warnings).push(`${label} ${key}: missing translation`);
        }
      }
      for (const [key, text] of Object.entries(catalog)) {
        if (!english.has(key)) errors.push(`${label} ${key}: stale translation`);
        if (typeof text !== 'string' || !text.trim()) {
          errors.push(`${label} ${key}: expected nonempty text`);
          continue;
        }
        if (english.has(key) && placeholders(text) !== placeholders(english.get(key))) {
          errors.push(`${label} ${key}: placeholder mismatch`);
        }
        const previous = seen.get(key);
        if (previous && previous.text !== text)
          errors.push(`${label} ${key}: conflicting translation in ${previous.name}`);
        else seen.set(key, { name, text });
      }
    }
  }
  return { errors, warnings };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { messages, conflicts, invalid, packages } = extract();
  if (invalid.length > 0) {
    console.error(`Invalid English messages:\n${invalid.join('\n')}`);
    process.exit(1);
  }
  if (conflicts.length > 0) {
    console.error(`One key, two English texts:\n${conflicts.join('\n')}`);
    process.exit(1);
  }
  const target = path.join(packageDirectory, 'locales/en.json');
  const next = `${JSON.stringify(messages, null, 2)}\n`;
  const fill = process.argv.indexOf('--fill');
  if (fill !== -1) {
    const tag = process.argv[fill + 1];
    if (
      !tag ||
      tag === 'en' ||
      !/^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/u.test(tag) ||
      Intl.getCanonicalLocales(tag)[0] !== tag
    ) {
      throw new Error('--fill requires a canonical non-English locale tag');
    }
    for (const [directory, english] of packages) {
      const file = path.join(directory, 'locales', `${tag}.json`);
      // Only fill catalogs already maintained by the package.
      if (!existsSync(file)) continue;
      const catalog = JSON.parse(readFileSync(file, 'utf8'));
      if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)) {
        throw new Error(`${file}: expected a JSON object`);
      }
      const missing = [...english.keys()].filter((key) => !Object.hasOwn(catalog, key));
      if (missing.length === 0) continue;
      for (const key of missing) catalog[key] = '';
      const sorted = Object.fromEntries(Object.entries(catalog).sort(([a], [b]) => a.localeCompare(b)));
      writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`);
      console.log(`${path.relative(repository, file)}: added ${missing.length} missing keys`);
    }
  } else if (process.argv.includes('--check')) {
    const { errors, warnings } = checkTranslations(packages);
    for (const warning of warnings) console.warn(warning);
    if (errors.length > 0) {
      console.error(`Invalid translations:\n${errors.join('\n')}`);
      process.exit(1);
    }
    if (readFileSync(target, 'utf8') !== next) {
      console.error('locales/en.json is stale. Run: node packages/foundations/po-lang/scripts/extractEn.mjs');
      process.exit(1);
    }
  } else writeFileSync(target, next);
  console.log(`${Object.keys(messages).length} messages`);
}
