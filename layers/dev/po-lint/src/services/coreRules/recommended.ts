import type { Severity } from '../../types/vibeLint';

export const recommended: { rules: Record<string, Severity> } = {
  rules: {
    'no-default-export': 'error',
    'barrel-pure-reexport': 'off',
    'boundary-import-allowlist': 'off',
    'direct-export-only': 'warn',
    'no-namespace-reexport': 'error',
    'no-package-reexport-in-apps': 'off',
    'no-any-type': 'error',
    'prefer-strict-types': 'warn',
    'throw-error-pattern': 'error',
    'no-swallowed-errors': 'error',
    'require-logger-service': 'warn',
    'no-magic-strings': 'warn',
    'prefer-named-constants': 'warn',
    'no-unnecessary-abstraction': 'warn',
    'max-two-components-per-file': 'off',
    'env-schema-config-generatable': 'error',
    // Off by default: presets opt in per area as files are renamed.
    'file-naming-convention': 'off',
  },
};
