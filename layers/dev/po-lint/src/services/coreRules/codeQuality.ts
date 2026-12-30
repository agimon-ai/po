import type { RuleDefinition } from '../../types/vibeLint';

export const noMagicStrings: RuleDefinition = {
  rule: 'Extract repeated string literals, externally significant string tokens, and non-obvious numbers to named constants. Do not require constants for a string literal that appears only once and is local context, UI copy, a test fixture value, or an object property value. Exceptions: CSS/Tailwind classNames (always inline), TanStack Router route paths, and Storybook tags.',
  rationale:
    'Named constants are useful when a value can drift, carries external meaning, or is reused. One-off local strings are clearer inline and should not be promoted to constants just to satisfy lint.',
  passExamples: [
    `const MAX_ITEMS_PER_PAGE = 50;`,
    `import { USER_ROLES } from '@/constants/roles';\nif (user.role === USER_ROLES.ADMIN) { /* ... */ }`,
    `throw new Error('Project not found');`,
    `const buttonLabel = 'Save changes';`,
    `<div className="flex items-center gap-2">`, // exception: inline CSS
  ],
  failExamples: [
    `if (user.role === 'admin') { /* ... */ }\nreturn user.role === 'admin';`,
    `localStorage.setItem('session-token', token);\nlocalStorage.getItem('session-token');`,
    `if (status === 200) { /* ... */ }`,
  ],
};

export const preferNamedConstants: RuleDefinition = {
  rule: 'Use named constants for reusable values. Keep single-use local string literals inline. Use local constants for file-specific repeated values, and global constants in src/constants/ only for cross-file values or public contracts.',
  rationale: 'Centralised constants prevent value drift across files and make updates atomic.',
  passExamples: [
    `import status from 'http-status';\nif (statusCode === status.OK) { /* ... */ }`,
    `const title = 'Recent receipts';`,
  ],
  failExamples: [
    `if (statusCode === 200) { /* ... */ }`,
    `fetch('/api/projects');\nqueryClient.invalidateQueries({ queryKey: ['/api/projects'] });`,
  ],
};

export const noUnnecessaryAbstraction: RuleDefinition = {
  rule: 'Do not create wrapper functions that add no value , call constructors and methods directly',
  rationale: 'Pointless wrappers add indirection without benefit, making the codebase harder to navigate and debug.',
  passExamples: [`const user = new User();`],
  failExamples: [`function createUser() { return new User(); }\nconst user = createUser();`],
};
