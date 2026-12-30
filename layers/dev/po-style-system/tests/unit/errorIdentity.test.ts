import { describe, expect, it } from 'vitest';

import { DesignCheckError } from '../../src/dataTypes/DesignCheckError';
import { RenderImageError } from '../../src/dataTypes/RenderImageError';
import { RenderImageSessionError } from '../../src/dataTypes/RenderImageSessionError';
import { StoryResolutionError } from '../../src/dataTypes/StoryResolutionError';
import { StoryThumbnailError } from '../../src/dataTypes/StoryThumbnailError';
import { StyleRuleProposalStaleError } from '../../src/dataTypes/StyleRuleProposalStaleError';
import { TargetApprovalStaleError } from '../../src/dataTypes/TargetApprovalStaleError';

describe('po-style-system error identity', () => {
  it('DesignCheckError preserves tag, name, message, cause, and instanceof', () => {
    const cause = new Error('root');
    const err = new DesignCheckError({ message: 'storyPath is required', cause });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(DesignCheckError);
    expect(err._tag).toBe('DesignCheckError');
    expect(err.name).toBe('DesignCheckError');
    expect(err.message).toBe('storyPath is required');
    expect(err.cause).toBe(cause);
  });

  it('RenderImageError preserves tag, name, message, status, and instanceof', () => {
    const err = new RenderImageError({ message: 'Screenshot not found.', status: 404 });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(RenderImageError);
    expect(err._tag).toBe('RenderImageError');
    expect(err.name).toBe('RenderImageError');
    expect(err.message).toBe('Screenshot not found.');
    expect(err.status).toBe(404);
  });

  it('RenderImageSessionError preserves tag, name, message, and instanceof', () => {
    const err = new RenderImageSessionError({ message: 'Wrong session.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(RenderImageSessionError);
    expect(err._tag).toBe('RenderImageSessionError');
    expect(err.name).toBe('RenderImageSessionError');
    expect(err.message).toBe('Wrong session.');
  });

  it('StoryResolutionError derives message from resolution.warning', () => {
    const resolution = { status: 'missing', warning: 'Story not found' };
    const err = new StoryResolutionError({ resolution });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(StoryResolutionError);
    expect(err._tag).toBe('StoryResolutionError');
    expect(err.name).toBe('StoryResolutionError');
    expect(err.resolution).toBe(resolution);
    expect(err.message).toBe('Story not found');
  });

  it('StoryThumbnailError preserves tag, name, message, status, and instanceof', () => {
    const err = new StoryThumbnailError({ message: 'Unavailable.', status: 503 });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(StoryThumbnailError);
    expect(err._tag).toBe('StoryThumbnailError');
    expect(err.name).toBe('StoryThumbnailError');
    expect(err.message).toBe('Unavailable.');
    expect(err.status).toBe(503);
  });

  it('StyleRuleProposalStaleError has fixed message, tag, name, and instanceof', () => {
    const err = new StyleRuleProposalStaleError();
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(StyleRuleProposalStaleError);
    expect(err._tag).toBe('StyleRuleProposalStaleError');
    expect(err.name).toBe('StyleRuleProposalStaleError');
    expect(err.message).toBe('Style rule target changed. Rebuild and request fresh approval.');
  });

  it('TargetApprovalStaleError has fixed message, tag, name, and instanceof', () => {
    const err = new TargetApprovalStaleError();
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(TargetApprovalStaleError);
    expect(err._tag).toBe('TargetApprovalStaleError');
    expect(err.name).toBe('TargetApprovalStaleError');
    expect(err.message).toBe('Story target evidence changed. Request fresh human approval.');
  });
});
