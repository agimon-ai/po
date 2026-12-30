import { t } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

import {
  canSaveDraft,
  filterPrompts,
  promptSearchIndex,
  searchPromptIndex,
  commitDraft,
  draftOf,
  EMPTY_DRAFT,
  type PromptsMutationApi,
  renamedFrom,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/promptsActions';

function api(overrides: Partial<PromptsMutationApi> = {}): PromptsMutationApi {
  return {
    save: overrides.save ?? vi.fn(async () => undefined),
    remove: overrides.remove ?? vi.fn(async () => undefined),
  };
}

describe('drafts', () => {
  it('starts empty for a new prompt', () => {
    expect(EMPTY_DRAFT).toEqual({ name: '', text: '', original: '' });
    expect(canSaveDraft(EMPTY_DRAFT)).toBe(false);
  });

  it('remembers the name it is replacing when editing', () => {
    expect(draftOf({ name: 'review', description: 'r', text: 'body' })).toEqual({
      name: 'review',
      text: 'body',
      original: 'review',
    });
  });

  it('refuses a draft missing a name or a body', () => {
    expect(canSaveDraft({ name: '  ', text: 'body', original: '' })).toBe(false);
    expect(canSaveDraft({ name: 'review', text: '  ', original: '' })).toBe(false);
    expect(canSaveDraft({ name: 'review', text: 'body', original: '' })).toBe(true);
  });

  it('detects a rename, and only a rename', () => {
    expect(renamedFrom({ name: 'new', text: 'x', original: 'old' })).toBe('old');
    expect(renamedFrom({ name: 'same', text: 'x', original: 'same' })).toBeUndefined();
    expect(renamedFrom({ name: 'fresh', text: 'x', original: '' })).toBeUndefined();
  });
});

describe('committing a draft', () => {
  it('writes a new prompt without deleting anything', async () => {
    const mutations = api();

    await expect(commitDraft({ name: 'review', text: 'body', original: '' }, mutations, t)).resolves.toBeUndefined();

    expect(mutations.save).toHaveBeenCalledWith('review', 'body');
    expect(mutations.remove).not.toHaveBeenCalled();
  });

  it('trims the name before writing', async () => {
    const mutations = api();

    await commitDraft({ name: '  review  ', text: 'body', original: '' }, mutations, t);

    expect(mutations.save).toHaveBeenCalledWith('review', 'body');
  });

  it('removes the old template after a rename', async () => {
    const mutations = api();

    await expect(
      commitDraft({ name: 'audit', text: 'body', original: 'review' }, mutations, t),
    ).resolves.toBeUndefined();

    expect(mutations.remove).toHaveBeenCalledWith('review');
  });

  it('keeps the original when the write failed', async () => {
    const mutations = api({ save: vi.fn(async () => ({ error: 'disk full' })) });

    await expect(commitDraft({ name: 'audit', text: 'body', original: 'review' }, mutations, t)).resolves.toEqual({
      error: 'disk full',
    });

    expect(mutations.remove).not.toHaveBeenCalled();
  });

  it('reports a rename that left the old template behind', async () => {
    const mutations = api({ remove: vi.fn(async () => ({ error: 'read-only' })) });

    await expect(commitDraft({ name: 'audit', text: 'body', original: 'review' }, mutations, t)).resolves.toEqual({
      error: 'Saved /audit, but /review could not be removed: read-only',
    });
  });
});

describe('filtering', () => {
  const prompts = [
    { name: 'review', description: 'Review the diff', text: 'a' },
    { name: 'ship', description: 'Release it', text: 'b' },
  ];

  it('matches on the name and on the description', () => {
    expect(filterPrompts(prompts, 'rev').map((prompt) => prompt.name)).toEqual(['review']);
    expect(filterPrompts(prompts, 'release').map((prompt) => prompt.name)).toEqual(['ship']);
  });

  it('ignores case and surrounding space, and keeps everything for an empty filter', () => {
    expect(filterPrompts(prompts, '  SHIP ').map((prompt) => prompt.name)).toEqual(['ship']);
    expect(filterPrompts(prompts, '   ')).toHaveLength(2);
  });

  it('answers nothing when no entry matches', () => {
    expect(filterPrompts(prompts, 'zzz')).toEqual([]);
  });
});

describe('indexed native prompt search', () => {
  const prompts = Array.from({ length: 80 }, (_, index) => ({
    name: `prompt-${index}`,
    description: index % 2 ? 'Review changes' : 'Explain flow',
    text: `Full body ${index}`,
  }));
  it('preserves existing matching, order, and full action payloads', () => {
    const index = promptSearchIndex(prompts);
    for (const query of ['', '  REVIEW  ', 'prompt-79', 'flow', 'missing', 'prompt-1 Review']) {
      const matches = searchPromptIndex(index, query);
      expect(matches).toEqual(filterPrompts(prompts, query));
      for (const prompt of matches) expect(prompts).toContain(prompt);
    }
  });
  it('leaves the final match reachable through three-match reveals', () => {
    const matches = searchPromptIndex(promptSearchIndex(prompts), '');
    expect(matches.slice(0, 3)).toHaveLength(3);
    let count = 3;
    while (count < matches.length) count += 3;
    expect(matches.slice(0, count)).toEqual(prompts);
    expect(matches.at(-1)?.text).toBe('Full body 79');
    expect(searchPromptIndex(promptSearchIndex([prompts[79]!]), '')).toEqual([prompts[79]]);
  });
});
