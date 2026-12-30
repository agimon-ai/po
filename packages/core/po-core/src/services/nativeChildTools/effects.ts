import type { PoCodemodeEffect } from '../../schemas/codemode';

/** What each native coding tool may mutate. Shared by Node and Edge so effect ceilings agree on both hosts. */
export const NATIVE_TOOL_EFFECTS: Readonly<Record<string, PoCodemodeEffect>> = Object.freeze({
  read: 'read',
  grep: 'read',
  find: 'read',
  ls: 'read',
  bash: 'write',
  edit: 'write',
  write: 'write',
});
