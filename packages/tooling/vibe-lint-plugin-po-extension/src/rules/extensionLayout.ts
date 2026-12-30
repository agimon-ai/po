// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import path from 'node:path';

import { scanExtensions } from '@agimon-ai/po-build';
import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { projectPath } from './manifestEntries.js';

/**
 * The folder convention, enforced from the same scanner that builds it.
 *
 * These rules deliberately import `@agimon-ai/po-build` rather than
 * restating its vocabulary. A second copy of "which folders are surfaces" is
 * exactly the drift the folder convention exists to remove, and a lint that
 * disagrees with the build is worse than no lint: it either blocks a legal
 * layout or blesses one the generator will ignore.
 */

const BACKEND_GROUP = '/(backend)/';
const PLUGIN_ABI = '@agimon-ai/po-core/pluginAbi';
const MCP_FACET = '@agimon-ai/po-core/mcpFacet';
const FRONTEND_GROUP = '/(frontend)/';

function sideOf(posixPath: string): 'backend' | 'frontend' | undefined {
  const padded = `/${posixPath}`;
  if (padded.includes(BACKEND_GROUP)) return 'backend';
  if (padded.includes(FRONTEND_GROUP)) return 'frontend';
  return undefined;
}

/**
 * A routed file sits somewhere the scanner understands.
 *
 * The scanner already answers this, and answers it the way the build will, so
 * the rule reports its notices rather than reimplementing them. A misspelled
 * surface, a dynamic segment outside `api/`, a contribution above its side
 * group and a stray file at a side root all surface here, at the file that
 * caused them, instead of as a silently missing contribution at runtime.
 */
export const poRoutedFilePosition: RuleDefinition = {
  preflight: true,
  rule: 'A file under the extensions routing root sits at a position the folder convention defines and names the platform it serves',
  rationale:
    'The generator reads the path and nothing else. A file it cannot place contributes nothing, and does so without failing, which is the most expensive way for a layout mistake to behave. The filename is half of that position: a public file naming no platform is read as neutral, and the convention no longer has a neutral file.',
  check(filePath, configRoot) {
    const relative = projectPath(filePath, configRoot);
    if (!relative || !relative.startsWith('src/extension')) return null;
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;

    // A notice can name a folder rather than a file, such as a misspelled
    // surface, so every file beneath it reports the same cause.
    const notice = scanExtensions({ packageDir: configRoot }).notices.find(
      (entry) => relative === entry.path || relative.startsWith(`${entry.path}/`),
    );
    return notice === undefined ? null : notice.message;
  },
};

/**
 * Browser code cannot import backend code, and backend code cannot import browser code.
 *
 * They are compiled by different toolchains against different libraries and
 * shipped differently: the backend is built to dist for Node, the browser half
 * ships as source and is bundled by the cockpit. A single import across the
 * line pulls JSX and DOM types into the Node build, or a Node builtin into the
 * browser bundle, and the failure surfaces far from its cause.
 *
 * Shared code goes in `src/types`, `src/constants` or `src/schemas`, and the
 * generated API contract carries anything the browser needs to know about a
 * route.
 */
export const poExtensionSideBoundary: RuleDefinition = {
  preflight: true,
  rule: 'Browser and backend code stay separate',
  rationale:
    'The two sides target different runtimes and ship by different routes. Crossing the line compiles today and breaks in the bundle, far from the import that caused it.',
  check(filePath, configRoot) {
    const relative = projectPath(filePath, configRoot);
    if (!relative) return null;
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;

    const side = sideOf(relative);
    if (side === undefined) return null;

    const contents = fs.readFileSync(filePath, 'utf8');

    const opposite = side === 'backend' ? 'frontend' : 'backend';
    const marker = `(${opposite})`;
    const crossing = [...contents.matchAll(/from\s+'([^']+)'|import\s*\(\s*'([^']+)'/gu)]
      .map((match) => match[1] ?? match[2] ?? '')
      .find((specifier) => specifier.includes(marker));

    if (crossing === undefined) return null;
    return `This ${side} file imports '${crossing}', which is ${opposite} code. Move what both sides need into src/types, src/constants or src/schemas, or let the generated API contract carry it.`;
  },
};

/** Legacy implementation roots replaced by named routed surfaces and host-neutral services. */
export const poLegacySourceRoot: RuleDefinition = {
  preflight: true,
  rule: 'Host-specific code lives in named routed files, not under src/controllers, src/tools or src/web',
  rationale:
    'Generic controller, tool, and web roots hide scope, side, and surface identity. Routed paths state those contracts, colocated private folders hold their surface code, and services hold host-neutral logic.',
  check(filePath, configRoot) {
    const relative = projectPath(filePath, configRoot);
    if (!relative) return null;
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;

    if (relative.startsWith('src/tools/') || relative.startsWith('src/controllers/')) {
      return 'Move host-neutral logic to src/services and each host contribution to a named routed file under src/extensions.';
    }
    if (relative.startsWith('src/web/')) {
      return 'src/web is retired. Colocate browser code under src/extensions/**/(frontend)/_components (.tsx) and _lib (.ts), beside the routed file that renders it.';
    }
    return null;
  },
};

// A model is evaluated at build time, not mounted through the plugin ABI.
function modelDeclaration(filePath: string, relative: string): string | null {
  const file = ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
  const problem = 'Import { schema } from local src/services/.../schema.<dialect> and export default schema.';
  const dialect = /\.(sqlite|postgres)\.server\.ts$/u.exec(relative)?.[1];
  const [entry, declaration] = file.statements;
  if (
    !dialect ||
    file.statements.length !== 2 ||
    !entry ||
    !ts.isImportDeclaration(entry) ||
    !ts.isStringLiteral(entry.moduleSpecifier) ||
    !declaration ||
    !ts.isExportAssignment(declaration) ||
    declaration.isExportEquals
  )
    return problem;
  const spec = entry.moduleSpecifier.text;
  const local = path.posix.join(path.posix.dirname(relative), spec);
  const clause = entry.importClause;
  const bindings = clause?.namedBindings;
  if (
    !spec.startsWith('../') ||
    !local.startsWith('src/services/') ||
    path.posix.basename(local).replace(/\.[jt]s$/u, '') !== 'schema.' + dialect ||
    clause?.isTypeOnly ||
    clause?.name ||
    !bindings ||
    !ts.isNamedImports(bindings) ||
    bindings.elements.length !== 1
  )
    return problem;
  const item = bindings.elements[0];
  return item &&
    !item.isTypeOnly &&
    (item.propertyName ?? item.name).text === 'schema' &&
    declaration.expression.getText() === item.name.text
    ? null
    : problem;
}

/** Scanned routes are declarations, while implementation and public symbols live outside the routing tree. */
export const poRoutedFileContract: RuleDefinition = {
  preflight: true,
  rule: 'Every routed extension file default-exports one typed define declaration and no named exports',
  rationale:
    'A route is a host contract identified by its path. Freeform implementation and named exports turn the routing tree into a second implementation or public API layer.',
  check(filePath, configRoot) {
    const relative = projectPath(filePath, configRoot);
    if (!relative || !relative.startsWith('src/extension')) return null;
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    if (/^src\/extensions\/\(backend\)\/model\/[^/]+\.server\.ts$/u.test(relative))
      return modelDeclaration(filePath, relative);
    const entry = scanExtensions({ packageDir: configRoot }).entries.find((candidate) => candidate.file === relative);
    if (!entry) return null;

    const source = fs.readFileSync(filePath, 'utf8');
    if (/\bexport\s+(?!default\b)/u.test(source)) {
      return 'Move named exports to src/services, src/types, or a private colocated _lib module. The routed file exports only its default declaration.';
    }
    // The type argument list is optional: a helper such as `defineHook` is
    // generic over the event so the handler sees a precise payload, and naming
    // that event is the documented way to write one. Arguments may nest two levels,
    // as in `defineHook<'agent_start', never, PoRootIdentity<'id'>>`.
    // A root whose activities read its own tag binds it to a local const first,
    // as in `const root = defineRoot(...); export default root;`.
    const call = String.raw`\s*(?:<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>\s*)?\(`;
    const local = /\bexport\s+default\s+([A-Za-z_$][\w$]*)\s*;/u.exec(source)?.[1];
    const helper = local
      ? new RegExp(String.raw`\bconst\s+${local}\s*=\s*(define[A-Z][A-Za-z0-9]*)${call}`, 'u').exec(source)?.[1]
      : new RegExp(String.raw`\bexport\s+default\s+(define[A-Z][A-Za-z0-9]*)${call}`, 'u').exec(source)?.[1];
    if (!helper) {
      return 'Default-export the routed contract directly through its surface define helper, such as defineRoot, defineTool, defineHook, or defineRoute.';
    }
    if (/(?:^|\/)root\.server\.ts$/u.test(relative) && helper !== 'defineRoot') {
      return 'A routed root.server.ts default-exports defineRoot(Effect, { id, inject, services }).';
    }
    // Presentation helpers belong to the client bundles, not the Effect server ABI.
    const abi =
      entry.side === 'frontend'
        ? `@agimon-ai/po-core/${entry.platform === 'native' ? 'native' : 'web'}`
        : entry.platform === 'mcp'
          ? MCP_FACET
          : PLUGIN_ABI;
    const importsHelper = [...source.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/gu)].some(
      (match) =>
        match[2] === abi &&
        (match[1] ?? '').split(',').some(
          (name) =>
            name
              .trim()
              .split(/\s+as\s+/u)
              .pop() === helper,
        ),
    );
    if (!importsHelper) {
      return `Import ${helper} from ${abi}; @agimon-ai/po-core/extensionFile and local wrappers are retired.`;
    }
    if (
      /\bexport\s+default\s+defineRoutedContribution\s*\(/u.test(source) &&
      !/\bcardinality\s*:\s*['"](?:optional|many|collection)['"]/u.test(source)
    ) {
      return 'Use the typed surface define helper for a single contribution. defineRoutedContribution requires explicit optional, many, or collection cardinality.';
    }
    return null;
  },
};
