// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { runtimeLocation, runtimeModuleSpecifiers } from './edgePortable.js';
import { projectPath, readPackageManifest } from './manifestEntries.js';
import allowlist from './poDbRawSqliteAllowlist.json' with { type: 'json' };

const legacyDrivers = new Map(Object.entries(allowlist.drivers));
const rawSqliteAllowed: ReadonlySet<string> = new Set(allowlist.shrinkOnly);
/** Packages that own SQLite itself: the contract, the hosts, the durable store and po-db. */
const SQLITE_OWNERS =
  /^@agimon-ai\/(?:po-contract|po-core|po-persist|po-host-node|po-db|po-db-sqlite|po-cloudflare|vibe-lint-plugin-.*)$/u;
const SQLITE_DRIVER =
  /^(?:node:sqlite|bun:sqlite|better-sqlite3|sqlite3?|sql\.js|@libsql\/client|libsql|expo-sqlite|@sqlite\.org\/sqlite-wasm)(?:\/|$)/u;
const RAW_DRIZZLE_DRIVERS =
  /^drizzle-orm\/(?:better-sqlite3|node-sqlite|sqlite-proxy|pg-proxy|pglite|vercel-postgres|cloudflare-d1|bun-sql|node-postgres|postgres-js|durable-sqlite|libsql|bun-sqlite|op-sqlite|expo-sqlite|d1|neon-http|neon-serverless|mysql2)(?:\/|$)/u;

const readText = (filePath: string): string | undefined =>
  fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined;

const runtimeSource = (filePath: string, configRoot: string): string | undefined => {
  const relative = projectPath(filePath, configRoot);
  if (
    !relative?.startsWith('src/') ||
    !/\.[cm]?[jt]sx?$/u.test(relative) ||
    /\.(?:test|d)\.[cm]?[jt]sx?$/u.test(relative)
  )
    return undefined;
  return relative;
};

/** po-db-no-raw-drizzle-drivers: Drizzle runs only over Po's injected connection, never a bundled driver. */
export const poDbNoRawDrizzleDrivers: RuleDefinition = {
  preflight: true,
  rule: 'Never import a Drizzle driver (better-sqlite3, node-postgres, durable-sqlite, ...) in portable src; use the model-bound usePoDb handle',
  rationale:
    'Bundled drivers bypass PoPlatform injection, break edge portability and open a second connection with its own transaction rules.',
  check(filePath, configRoot) {
    if (runtimeSource(filePath, configRoot) === undefined) return null;
    const source = readText(filePath);
    if (!source?.includes('drizzle-orm/')) return null;
    const found = runtimeModuleSpecifiers(ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true)).filter(
      (specifier) => RAW_DRIZZLE_DRIVERS.test(specifier),
    );
    return found.length ? `Raw Drizzle driver import: ${found.join(', ')}. Use the model-bound usePoDb handle.` : null;
  },
};

/** po-db-no-raw-sqlite: plugins keep rows in po/db namespaces, not their own SQLite files (shrink-only allowlist). */
export const poDbNoRawSqlite: RuleDefinition = {
  preflight: true,
  rule: 'Plugins keep host data in po/db (usePoDb) instead of opening their own SQLite through PO_SQLITE_CONTRACT',
  rationale:
    'Standalone stores miss the shared migration ledger, namespace guard, purge log and backend portability. Existing ones are grandfathered by file until moved.',
  check(filePath, configRoot) {
    const relative = runtimeSource(filePath, configRoot);
    if (relative === undefined) return null;
    const name = readPackageManifest(configRoot)?.name ?? '';
    if (SQLITE_OWNERS.test(name)) return null;
    const source = readText(filePath);
    if (source === undefined) return null;
    const key = `${name}/${relative}`;
    // Better Auth owns the issuer's credential schema, isolated from host application rows.
    // Only this composition root may request the injected SQLite contract, never a driver.
    const legacy = legacyDrivers.get(key);
    if (legacy || /sqlite|libsql|sql\.js/iu.test(source)) {
      const drivers = runtimeModuleSpecifiers(
        ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true),
      ).filter((specifier) => SQLITE_DRIVER.test(specifier));
      if (legacy && !drivers.includes(legacy))
        return key + ' no longer imports ' + legacy + '. Remove it from poDbRawSqliteAllowlist.json.';
      const driver = drivers.find((name) => name !== legacy);
      if (driver) return 'Raw SQLite driver import: ' + driver + '. Keep host rows in po/db.';
    }
    if (key === '@agimon-ai/po-auth-server/src/extensions/server.ts') return null;
    const uses = /\bPO_SQLITE_CONTRACT\b/u.test(source);
    if (rawSqliteAllowed.has(key))
      return uses ? null : `${key} no longer uses PO_SQLITE_CONTRACT. Remove it from poDbRawSqliteAllowlist.json.`;
    return uses ? 'PO_SQLITE_CONTRACT in a plugin. Keep host rows in po/db: usePoDb.' : null;
  },
};

/** po-db-no-mutate-handle: the shared handle is read-only; per-connection state lives in a WeakMap. */
export const poDbNoMutateHandle: RuleDefinition = {
  preflight: true,
  rule: 'Never attach properties or Symbols to the shared PoDb handle; keep per-connection state in a WeakMap<PoDb, ...>',
  rationale:
    'One handle serves every package. Mutating it couples packages through hidden state and survives hot reload in surprising ways.',
  check(filePath, configRoot) {
    if (runtimeSource(filePath, configRoot) === undefined) return null;
    const source = readText(filePath);
    if (source === undefined || !source.includes('@agimon-ai/po-db')) return null;
    const mutation =
      /\b(?:db|poDb|database|handle)\s*(?:as\s+[^)\]=]+)?\)?\s*\[[^\]]+\]\s*(?:=|\?\?=|\|\|=)(?!=)|Reflect\.(?:set|defineProperty)\(\s*(?:db|poDb)\b|Object\.defineProperty\(\s*(?:db|poDb)\b/u;
    return mutation.test(source)
      ? 'The PoDb handle is mutated. Keep per-connection state in a module WeakMap<PoDb, ...>.'
      : null;
  },
};

const MODEL_DIR = 'src/extensions/(backend)/model';
const LOCK = 'drizzle/migrations.lock.json';
const HOSTS =
  /^@agimon-ai\/(?:po-db|po-persist|po-cli|po-core|po-contract|po-cloudflare|po-db-postgres|po-db-sqlite|po-registry)$/u;

function storageUse(filePath: string, relative: string, name: string): string | boolean {
  const source = readText(filePath);
  if (!source || !/(?:[Dd]b|model|schema|PO_DB|namespace|[Dd]rizzle)/u.test(source)) return false;
  const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  for (const spec of runtimeModuleSpecifiers(file)) {
    if (spec === '@agimon-ai/po-db/model' || /^@agimon-ai\/po-db-(?:sqlite|postgres)\/schema$/u.test(spec)) continue;
    const local = spec.startsWith('.')
      ? path.posix.normalize(path.posix.join(path.posix.dirname(relative), spec))
      : undefined;
    if (/(?:^|\/)extensions\/.*\/model\//u.test(spec))
      return 'Runtime services import their local src/services/.../schema.ts, never extension model routes.';
    if (!/(?:^|\/)(?:model|schema)(?:\.[jt]s)?(?:\/|$)/u.test(spec)) continue;
    if (local ? !local.startsWith('../') : spec.startsWith(name + '/')) continue;
    if (local || spec.startsWith('@agimon-ai/') || spec.includes('/src/services/'))
      return 'Cannot import another package’s model or schema: ' + spec;
  }
  if (HOSTS.test(name)) return false;
  let owner = false;
  const bindings = new Set(['usePoDb']);
  const visit = (node: ts.Node): string | undefined => {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'usePoDb' && !node.isTypeOnly)
      bindings.add(node.name.text);
    if (
      ts.isIdentifier(node) &&
      /^(?:PO_DB_CONTRACT|PO_DB_SERVICE|DbConnection|PoDb|PoDbHandle|PoDbNamespace|createPoDb|openPoDbWithAdapter|defineDbMigrationContribution|poDrizzle|poPgDrizzle|poSqliteDrizzle)$/u.test(
        node.text,
      )
    )
      return 'Host-only database access: ' + node.text + '. Bind a local schema with usePoDb.';
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'namespace' &&
        /^(?:db|poDb|database)$/u.test(callee.expression.getText())
      )
        return 'Direct namespace access bypasses usePoDb.';
      if (bindings.has(ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText())) {
        owner = true;
        const options = node.arguments[1];
        if (
          options &&
          ts.isObjectLiteralExpression(options) &&
          options.properties.some(
            (property) => property.name && /^(ownerPackage|prefix)$/u.test(property.name.getText()),
          )
        )
          return 'usePoDb derives ownership from the admitted package; remove ownerPackage and prefix.';
      }
    }
    return ts.forEachChild(node, visit);
  };
  return visit(file) ?? owner;
}

// po-build --check replays the SQL and snapshots. Lint checks their ownership envelope.
function checkLock(text: string, name: string, prefix: string, dialects: string[]): string | null {
  try {
    const lock = JSON.parse(text);
    if (lock?.version !== 1 || lock.ownerPackage !== name || lock.prefix !== prefix)
      return 'Migration lock version or ownership does not match package.json.';
    for (const dialect of dialects) {
      const history = lock.revisions?.[dialect];
      if (!Array.isArray(history) || !history.length) return 'Missing ' + dialect + ' migration history.';
      const seen = new Set<string>();
      for (const revision of history) {
        if (
          typeof revision?.id !== 'string' ||
          !revision.id ||
          seen.has(revision.id) ||
          typeof revision.checksum !== 'string' ||
          !revision.checksum ||
          !Array.isArray(revision.extensions) ||
          !revision.extensions.every((value: unknown) => typeof value === 'string')
        )
          return 'Invalid or duplicate ' + dialect + ' revision in ' + LOCK;
        seen.add(revision.id);
      }
    }
    return null;
  } catch {
    return LOCK + ' is not valid JSON.';
  }
}

export const poDbMigrationsLocked: RuleDefinition = {
  preflight: true,
  rule: 'Declare storage through host models, commit generated drizzle history and access only local schemas through usePoDb',
  rationale: 'An unrestricted connection or foreign schema bypasses package ownership and the shared migration ledger.',
  check(filePath, configRoot) {
    const relative = projectPath(filePath, configRoot);
    if (!relative) return null;
    const runtime = runtimeSource(filePath, configRoot);
    if (!runtime && relative !== 'package.json' && relative !== LOCK) return null;
    const manifest = readPackageManifest(configRoot) as {
      name?: string;
      poServer?: { migrations?: { namespaces?: { prefix?: string; dialects?: string[] }[] } };
    } | null;
    const name = manifest?.name ?? '';
    if (runtime && !runtime.startsWith(MODEL_DIR + '/')) {
      const usage = storageUse(filePath, runtime, name);
      if (typeof usage === 'string') return usage;
      if (!usage) return null;
    }
    const dir = path.join(configRoot, MODEL_DIR);
    const hasModel = fs.existsSync(dir) && fs.readdirSync(dir).some((file) => file.endsWith('.server.ts'));
    const migrations = manifest?.poServer?.migrations;
    const lockPath = path.join(configRoot, LOCK);
    if (!hasModel && !runtime && !migrations && !fs.existsSync(lockPath)) return null;
    if (!hasModel) return 'Declare database ownership in ' + MODEL_DIR + '/<name>.sqlite.server.ts.';
    const namespaces = migrations?.namespaces;
    const namespace = namespaces?.[0];
    if (
      !name ||
      !Array.isArray(namespaces) ||
      namespaces.length !== 1 ||
      typeof namespace?.prefix !== 'string' ||
      !namespace.prefix.trim() ||
      !Array.isArray(namespace.dialects) ||
      !namespace.dialects.includes('sqlite') ||
      (namespace.dialects.length !== 1 &&
        (namespace.dialects.length !== 2 ||
          !['sqlite', 'postgres'].every((dialect) => namespace.dialects?.includes(dialect))))
    )
      return 'Generate migration ownership in poServer.migrations.namespaces with po-build.';
    const lock = readText(lockPath);
    return lock === undefined
      ? 'Missing ' + LOCK + ' for database owner.'
      : checkLock(lock, name, namespace.prefix, namespace.dialects);
  },
};

const standalone = /^@agimon-ai\/po-(?:federation|log|session-mcp)$/u;
const dialectHost = /^@agimon-ai\/po-db-(?:sqlite|postgres)$/u;

export const poDbModelLayout: RuleDefinition = {
  preflight: true,
  rule: 'Declare each physical model as <name>.<dialect>.server.ts with canonical SQLite tables.',
  rationale: 'Every model in an owner must support the same host dialects.',
  check(filePath, root) {
    const relative = projectPath(filePath, root);
    if (relative !== 'package.json' && !relative?.startsWith(MODEL_DIR + '/')) return null;
    const dir = path.join(root, MODEL_DIR);
    if (!fs.existsSync(dir)) return null;
    const sqlite = new Set<string>(),
      postgres = new Set<string>();
    for (const file of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()) {
      if (!/\.[cm]?[jt]sx?$/u.test(file)) continue;
      const match = /^([^.]+)\.(sqlite|postgres)\.server\.ts$/u.exec(path.basename(file));
      if (!match) return file + ': use <name>.sqlite.server.ts or <name>.postgres.server.ts.';
      const set = match[2] === 'sqlite' ? sqlite : postgres;
      const key = match[1]!;
      if (set.has(key)) return 'Duplicate model route: ' + file;
      set.add(key);
    }
    for (const name of postgres) if (!sqlite.has(name)) return 'Missing canonical ' + name + '.sqlite.server.ts';
    if (postgres.size)
      for (const name of sqlite) if (!postgres.has(name)) return 'Missing ' + name + '.postgres.server.ts';
    return null;
  },
};

export const poDbModelImportBoundary: RuleDefinition = {
  preflight: true,
  rule: 'Keep physical database models out of shared modules. Import their types only.',
  rationale: 'Loading a physical schema from a store bundles dialect implementations into every host.',
  check(filePath, root) {
    const relative = runtimeSource(filePath, root);
    if (!relative || relative.startsWith(MODEL_DIR + '/') || relative.startsWith('src/testing/')) return null;
    const source = readText(filePath);
    if (!source || !/sqlite|postgres/iu.test(source)) return null;
    const owner = readPackageManifest(root)?.name ?? '';
    for (const spec of runtimeModuleSpecifiers(ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true))) {
      if (
        /(?:^|\/)(?:schema|model|models|migrations|[^/]+(?=\.(?:sqlite|postgres)\.server))\.(?:sqlite|postgres)(?:\.server)?(?:\.[cm]?[jt]s)?$/u.test(
          spec,
        )
      ) {
        const hostLoader =
          (owner === '@agimon-ai/po-cli' && relative.startsWith('src/builders/server/')) ||
          (owner === '@agimon-ai/po-cloudflare' && relative.startsWith('src/composition/'));
        if (hostLoader && /\/(?:generated|extensions)\/(models|migrations)\.(sqlite|postgres)(?:\.[jt]s)?$/u.test(spec))
          continue;
        if (standalone.test(owner) && /\/generated\/(models|migrations)\.sqlite(?:\.[jt]s)?$/u.test(spec)) continue;
        return 'Import only types from physical database modules: ' + spec;
      }
    }
    return null;
  },
};

export const poDbDialectRuntimeBoundary: RuleDefinition = {
  preflight: true,
  rule: 'Keep concrete database drivers in their dialect host and PostgreSQL off edge targets.',
  rationale: 'The shared runtime must work with a host-injected dialect without loading another driver.',
  check(filePath, root) {
    const relative = projectPath(filePath, root);
    if (
      !relative ||
      (!runtimeSource(filePath, root) && !relative.endsWith('.edge.ts') && !runtimeLocation(filePath, root)?.portable)
    )
      return null;
    const source = readText(filePath);
    if (!source || !/postgres|sqlite|drizzle|pg|libsql|sql\.js|neondatabase/iu.test(source)) return null;
    const owner = readPackageManifest(root)?.name ?? '';
    for (const spec of runtimeModuleSpecifiers(ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true))) {
      if (SQLITE_DRIVER.test(spec) && !SQLITE_OWNERS.test(owner) && legacyDrivers.get(owner + '/' + relative) !== spec)
        return 'Use the injected SQLite runtime instead of ' + spec;
      const pg = /^(?:pg|postgres|pg-native|@electric-sql\/pglite|@neondatabase\/serverless)(?:\/|$)/u.test(spec);
      if (
        (pg ||
          /^(?:@agimon-ai\/po-db-postgres|drizzle-orm\/(?:pg-core|postgres-js|node-postgres|pglite|pg-proxy))(?:\/|$)/u.test(
            spec,
          ) ||
          /\.postgres(?:\.|$)/u.test(spec)) &&
        runtimeLocation(filePath, root)?.portable
      )
        return 'PostgreSQL runtime on edge: ' + spec;
      if (
        owner === '@agimon-ai/po-db' &&
        /^(?:drizzle-orm\/(?:pg-core|sqlite-core)|@agimon-ai\/po-db-(?:sqlite|postgres))(?:\/|$)/u.test(spec)
      )
        return 'Concrete dialect in shared po-db: ' + spec;
      if (pg && owner !== '@agimon-ai/po-db-postgres') return 'Use the injected PostgreSQL runtime instead of ' + spec;
    }
    return null;
  },
};

// Resolve named re-exports without loading dependencies or running a project typecheck.
function dbExport(file: string, spec: string, name: string, seen = new Set<string>()): string | undefined {
  if (/^@agimon-ai\/po-db(?:\/|$)/u.test(spec)) return name;
  if (!spec.startsWith('.')) return;
  const base = path.resolve(path.dirname(file), spec).replace(/\.js$/u, '');
  const target = [base + '.ts', base + '/index.ts'].find((item) => fs.existsSync(item));
  if (!target || seen.has(target)) return;
  seen.add(target);
  const module = ts.createSourceFile(target, fs.readFileSync(target, 'utf8'), ts.ScriptTarget.Latest, true);
  for (const entry of module.statements) {
    if (!ts.isExportDeclaration(entry) || !entry.moduleSpecifier || !ts.isStringLiteral(entry.moduleSpecifier))
      continue;
    const clause = entry.exportClause;
    const item =
      clause && ts.isNamedExports(clause) ? clause.elements.find((element) => element.name.text === name) : undefined;
    if (clause && !item) continue;
    const found = dbExport(target, entry.moduleSpecifier.text, item?.propertyName?.text ?? name, seen);
    if (found) return found;
  }
  return;
}

function portableViolation(file: ts.SourceFile) {
  // A single-file binder gives aliases and shadowed locals distinct identities.
  const options = { noResolve: true, noLib: true, allowJs: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name) => (name === file.fileName ? file : undefined);
  const checker = ts.createProgram([file.fileName], options, host).getTypeChecker();
  const exports = new Map<string, string | undefined>();
  function resolve(spec: string, name: string) {
    const key = spec + ':' + name;
    if (!exports.has(key)) exports.set(key, dbExport(file.fileName, spec, name));
    return exports.get(key);
  }
  function imported(node: ts.Node): string | undefined {
    const id = ts.isPropertyAccessExpression(node) ? node.expression : ts.isQualifiedName(node) ? node.left : node;
    if (!ts.isIdentifier(id)) return;
    const decl = checker.getSymbolAtLocation(id)?.declarations?.[0];
    if (!decl) return;
    if (ts.isImportSpecifier(decl)) {
      const spec = decl.parent.parent.parent.moduleSpecifier;
      if (ts.isStringLiteral(spec)) return resolve(spec.text, (decl.propertyName ?? decl.name).text);
    }
    if (ts.isNamespaceImport(decl)) {
      const spec = decl.parent.parent.moduleSpecifier;
      if (ts.isStringLiteral(spec)) return resolve(spec.text, node.getLastToken()?.getText() ?? '');
    }
    return;
  }
  type Kind = 'handle' | 'query' | 'builder' | 'dialect' | 'factory';
  const facts = new Map<ts.Symbol, Kind>();
  function bind(name: ts.BindingName, kind: Kind | undefined) {
    if (!kind) return;
    if (ts.isIdentifier(name)) {
      const symbol = checker.getSymbolAtLocation(name);
      if (symbol) facts.set(symbol, kind);
    } else
      for (const item of name.elements)
        if (ts.isBindingElement(item)) bind(item.name, member(kind, (item.propertyName ?? item.name).getText()));
  }
  function member(kind: Kind | undefined, key: string): Kind | undefined {
    if (kind === 'query' && key === 'db') return 'builder';
    if (kind === 'handle' && key === 'dialect') return 'dialect';
    return;
  }
  function origin(node: ts.Expression): Kind | undefined {
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAwaitExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isNonNullExpression(node)
    )
      return origin(node.expression);
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol && facts.has(symbol)) return facts.get(symbol);
    }
    if (ts.isPropertyAccessExpression(node))
      return member(origin(node.expression), node.name.text) ?? (imported(node) === 'usePoDb' ? 'factory' : undefined);
    if (ts.isCallExpression(node)) {
      const call = node.expression;

      if (ts.isPropertyAccessExpression(call)) {
        const receiver = origin(call.expression);
        if (
          call.name.text === 'query' &&
          (receiver === 'handle' ||
            (node.typeArguments?.length && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])))
        )
          return 'query';
        if (receiver === 'builder' || (receiver === 'handle' && /^(drizzle|sqlite|postgres)$/u.test(call.name.text)))
          return 'builder';
      }
    }
    return imported(node) === 'usePoDb' ? 'factory' : undefined;
  }
  function visit(node: ts.Node): string | undefined {
    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      const type = node.type && ts.isTypeReferenceNode(node.type) ? imported(node.type.typeName) : undefined;
      if (type && /^(?:ScopedPoDb(?:Namespace|Transaction)|PoDb(?:Namespace|Handle)?)$/u.test(type))
        bind(node.name, 'handle');
      else if (type === 'PortableQuery' || type === 'ModelQuery') bind(node.name, 'query');
      else if (node.initializer) bind(node.name, origin(node.initializer));
    }
    if (ts.isCallExpression(node) && origin(node.expression) === 'factory') {
      const options = node.arguments[1];
      if (options && ts.isObjectLiteralExpression(options))
        for (const property of options.properties) {
          const fn = ts.isPropertyAssignment(property) ? property.initializer : property;
          if (!ts.isMethodDeclaration(fn) && !ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) continue;
          const key = property.name?.getText();
          const parameter =
            key === 'onBind' ? fn.parameters[0] : key === 'onSessionRemoved' ? fn.parameters[1] : undefined;
          if (parameter) bind(parameter.name, 'handle');
        }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const callee = node.expression;
      const key = callee.name.text;
      const kind = origin(callee.expression);
      if (key === 'variant' && kind === 'query') return;
      if (key === 'transaction' && kind === 'handle') {
        const fn = node.arguments[0];
        if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.parameters[0])
          bind(fn.parameters[0].name, 'handle');
      }
      if (
        (kind === 'handle' && /^(sqlite|postgres|drizzle)$/u.test(key)) ||
        (kind === 'builder' && /^(all|get|run)$/u.test(key))
      )
        return (
          'Nonportable .' +
          key +
          '() at line ' +
          (file.getLineAndCharacterOfPosition(node.getStart()).line + 1) +
          '. Use tx.query and await the builder.'
        );
    }
    if (
      (ts.isBinaryExpression(node) && (origin(node.left) === 'dialect' || origin(node.right) === 'dialect')) ||
      (ts.isSwitchStatement(node) && origin(node.expression) === 'dialect')
    )
      return 'Use q.variant() instead of branching on the database dialect.';
    return ts.forEachChild(node, visit);
  }
  return visit(file) ?? null;
}

export const poDbPortableQuery: RuleDefinition = {
  preflight: true,
  rule: 'Use portable model queries, with dialect-specific operations inside q.variant().',
  rationale: 'SQLite terminals and ad hoc branches break otherwise portable stores on PostgreSQL.',
  check(filePath, root) {
    const relative = runtimeSource(filePath, root);
    if (!relative || /\/schema\.(sqlite|postgres)\.ts$/u.test(relative)) return null;
    const owner = readPackageManifest(root)?.name ?? '';
    if (owner === '@agimon-ai/po-logsink' && relative === 'src/models/schema.ts') return null;
    if (dialectHost.test(owner) || standalone.test(owner) || owner === '@agimon-ai/po-db') return null;
    const source = readText(filePath);
    if (!source || !/(?:drizzle|sqlite|postgres|dialect|\.\s*(?:all|get|run)\s*\()/iu.test(source)) return null;
    const file = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
    const builder = runtimeModuleSpecifiers(file).find(
      (spec) => /^drizzle-orm\/(sqlite-core|pg-core)(?:\/|$)/u.test(spec) || RAW_DRIZZLE_DRIVERS.test(spec),
    );
    if (builder) return 'Use tx.query instead of constructing a dialect builder from ' + builder;
    if (!/query|dialect|\.(?:sqlite|postgres|drizzle)\s*\(|po-db/iu.test(source)) return null;
    return portableViolation(file);
  },
};
