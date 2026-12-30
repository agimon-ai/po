import { describe, expect, it } from 'vitest';

import { OrgPluginLibraryError } from '../src/exports/desktopAccount';

describe('po-identity error identity', () => {
  it('OrgPluginLibraryError exposes _tag, name, status, message, and instanceof', () => {
    const err = new OrgPluginLibraryError({ status: 403 });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(OrgPluginLibraryError);
    expect(err._tag).toBe('OrgPluginLibraryError');
    expect(err.name).toBe('OrgPluginLibraryError');
    expect(err.status).toBe(403);
    expect(err.message).toBe("Po Cloud could not read this organization's plugin library (403).");
  });
});
