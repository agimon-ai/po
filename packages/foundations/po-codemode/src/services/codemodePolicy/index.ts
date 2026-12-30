import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

import { PO_CODEMODE_RESERVED_NAMES } from '../../constants/codemodePolicy';

/** The skill that teaches a namespace: its explicit guide, else `codemode-how-to-<kebab-name>`. */
export function codemodeGuide(namespace: Pick<PoCodemodeNamespace, 'name' | 'guide'>): string {
  return namespace.guide ?? `codemode-how-to-${namespace.name.replace(/[A-Z]/gu, (c) => `-${c.toLowerCase()}`)}`;
}

const NAMESPACE_NAME = /^[a-z][A-Za-z0-9]*$/u;

/** Throws when `name` cannot be a code-mode namespace. */
export function assertCodemodeNamespaceName(name: string): void {
  if (!NAMESPACE_NAME.test(name)) throw new Error(`Code-mode namespace "${name}" must match ${NAMESPACE_NAME}.`);
  if (PO_CODEMODE_RESERVED_NAMES.includes(name)) throw new Error(`Code-mode namespace "${name}" is reserved.`);
}
