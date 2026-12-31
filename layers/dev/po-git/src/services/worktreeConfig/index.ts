import { ConeFolder, ProfileName, SparsePolicy } from '@agimon-ai/po-sparo';
import { Schema } from 'effect';
import { parseDocument } from 'yaml';

import { WORKTREE_CONFIG_FILE } from '../../constants/git';
import { invalidRequest } from '../errors';
import type { WorktreeConfig, WorktreeConfigReaderInput, WorktreeSparseDefaults } from './type';

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalid(field: string): never {
  throw invalidRequest(`${field} is not valid.`, 'Fix the worktree configuration and try again.');
}

/** Sparse checkout names are separate from the launcher's selection.profile. */
export function validSparseProfile(value: unknown): value is string {
  return Schema.is(ProfileName)(value);
}

/** Only this plugin's supplied fields are consumed; unrelated workspace metadata is left alone. */
export function readWorktreeSparseDefaults(metadata: unknown): WorktreeSparseDefaults {
  if (metadata === undefined) return {};
  if (!object(metadata)) return invalid('Workspace metadata');
  const field = Object.hasOwn(metadata, 'git') ? 'git' : Object.hasOwn(metadata, 'sparo') ? 'sparo' : undefined;
  if (field === undefined) return {};
  const value = metadata[field];
  if (!object(value)) return invalid(`metadata.${field}`);
  const profileKey = field === 'sparo' ? 'profile' : 'sparseProfile';
  if (Object.hasOwn(value, profileKey) && !validSparseProfile(value[profileKey]))
    return invalid(`metadata.${field}.${profileKey}`);
  if (
    Object.hasOwn(value, 'extraFolders') &&
    (!Array.isArray(value.extraFolders) || !value.extraFolders.every(Schema.is(ConeFolder)))
  )
    return invalid(`metadata.${field}.extraFolders`);
  return {
    ...(value[profileKey] === undefined ? {} : { sparseProfile: value[profileKey] as string }),
    ...(value.extraFolders === undefined ? {} : { extraFolders: [...(value.extraFolders as string[])] }),
  };
}

/** Parse setup and sparse policy together, without repository-specific defaults. */
export function parseWorktreeConfig(text: string): WorktreeConfig {
  let value: unknown;
  try {
    const document = parseDocument(text, { resolveKnownTags: false });
    const issue = document.errors[0] ?? document.warnings[0];
    if (issue) throw issue;
    value = document.toJS();
  } catch {
    return invalid(WORKTREE_CONFIG_FILE);
  }
  // An empty YAML document is the same as a missing file, not an invalid supplied field.
  if (value === undefined || value === null) return {};
  if (!object(value)) return invalid(WORKTREE_CONFIG_FILE);
  const result: WorktreeConfig = {};
  if (Object.hasOwn(value, 'setup')) {
    const commands = Array.isArray(value.setup) ? value.setup : [value.setup];
    if (!commands.every((command): command is string => typeof command === 'string'))
      return invalid(`${WORKTREE_CONFIG_FILE} setup`);
    const setup = commands.filter((command) => command.trim() !== '').join(' && ');
    if (setup !== '') result.setup = setup;
  }
  if (Object.hasOwn(value, 'sparse')) {
    const sparse = Schema.decodeUnknownResult(SparsePolicy, { onExcessProperty: 'error' })(value.sparse);
    if (sparse._tag === 'Failure') return invalid(`${WORKTREE_CONFIG_FILE} sparse`);
    result.sparse = sparse.success;
  }
  return result;
}

/** One snapshot per repository in this composition, including missing or invalid files. */
export function createWorktreeConfigReader(
  input: WorktreeConfigReaderInput,
): (root: string) => Promise<WorktreeConfig> {
  const snapshots = new Map<string, Promise<WorktreeConfig>>();
  return (root) => {
    let snapshot = snapshots.get(root);
    if (snapshot === undefined) {
      snapshot = (async () => {
        const defaults = readWorktreeSparseDefaults(await input.readMetadata?.());
        let text: string;
        try {
          text = await input.readTextFile(`${root.replace(/\/$/u, '')}/${WORKTREE_CONFIG_FILE}`);
        } catch (error) {
          if (error instanceof Error && 'code' in error && (error.code === 'not_found' || error.code === 'ENOENT'))
            return Object.keys(defaults).length === 0 ? {} : { defaults };
          throw error;
        }
        const config = parseWorktreeConfig(text);
        return Object.keys(defaults).length === 0 ? config : { ...config, defaults };
      })();
      snapshots.set(root, snapshot);
    }
    return snapshot;
  };
}
