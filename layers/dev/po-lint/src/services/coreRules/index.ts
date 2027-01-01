import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { VibeLintPlugin } from '../../types/vibeLint';
import { noMagicStrings, noUnnecessaryAbstraction, preferNamedConstants } from './codeQuality';
import { maxTwoComponentsPerFile } from './componentOrganization';
import { createEnvSchemaRule } from './envSchemaRule';
import { noSwallowedErrors, requireLoggerService, throwErrorPattern } from './errorHandling';
import {
  barrelPureReexport,
  createBoundaryImportAllowlist,
  directExportOnly,
  noDefaultExport,
  noNamespaceReexport,
  noPackageReexportInApps,
} from './exportStandards';
import { createFileNamingConvention } from './fileNaming';
import { recommended } from './recommended';
import { createNoAnyType, preferStrictTypes } from './typeStandards';

/** Builtin rules retain upstream text, but filesystem checks use the admitted host. */
export function createCorePlugin(fs: FileSystem, path: Path.Path): VibeLintPlugin {
  return {
    name: 'core',
    rules: {
      'no-default-export': noDefaultExport,
      'barrel-pure-reexport': barrelPureReexport,
      'boundary-import-allowlist': createBoundaryImportAllowlist(fs, path),
      'direct-export-only': directExportOnly,
      'no-namespace-reexport': noNamespaceReexport,
      'no-any-type': createNoAnyType(fs),
      'prefer-strict-types': preferStrictTypes,
      'throw-error-pattern': throwErrorPattern,
      'no-swallowed-errors': noSwallowedErrors,
      'require-logger-service': requireLoggerService,
      'no-magic-strings': noMagicStrings,
      'prefer-named-constants': preferNamedConstants,
      'no-unnecessary-abstraction': noUnnecessaryAbstraction,
      'max-two-components-per-file': maxTwoComponentsPerFile,
      'no-package-reexport-in-apps': noPackageReexportInApps,
      'file-naming-convention': createFileNamingConvention(fs, path),
      'env-schema-config-generatable': createEnvSchemaRule(fs),
    },
    configs: { recommended },
  };
}
