import { describe, expect, it } from 'vitest';

import { DormantRecoveryError } from '../../src/dataTypes/dormantRecoveryErrors';
import { FixedPackageSelectionError } from '../../src/dataTypes/extensionAssemblerErrors';
import { RequestBodyTooLargeError } from '../../src/dataTypes/headlessServerErrors';
import { HostIntelligenceAuthorityError } from '../../src/dataTypes/intelligenceAuthorityErrors';
import { LimitReached, ScriptCompileError } from '../../src/dataTypes/isolateErrors';
import { NonVotingNotice } from '../../src/dataTypes/networkErrors';
import { AutomaticRecoveryTimeoutError, TargetedHold } from '../../src/dataTypes/runtimeErrors';
import { PackageReloadDeferredError } from '../../src/dataTypes/toolBoundaryHoldErrors';
import { WebPluginManifestError } from '../../src/exports/webBuilder';

describe('po error identity', () => {
  it('DormantRecoveryError preserves _tag, name, status, message, cause, and instanceof', () => {
    const cause = new Error('boom');
    const error = new DormantRecoveryError({ status: 503, message: 'Catalog busy.', cause });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(DormantRecoveryError);
    expect(error._tag).toBe('DormantRecoveryError');
    expect(error.name).toBe('DormantRecoveryError');
    expect(error.status).toBe(503);
    expect(error.message).toBe('Catalog busy.');
    expect(error.cause).toBe(cause);
  });

  it('FixedPackageSelectionError preserves _tag, name, message, and instanceof', () => {
    const error = new FixedPackageSelectionError({ message: 'fixed package' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(FixedPackageSelectionError);
    expect(error._tag).toBe('FixedPackageSelectionError');
    expect(error.name).toBe('FixedPackageSelectionError');
    expect(error.message).toBe('fixed package');
  });

  it('RequestBodyTooLargeError preserves _tag, name, default message, and instanceof', () => {
    const error = new RequestBodyTooLargeError();
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(RequestBodyTooLargeError);
    expect(error._tag).toBe('RequestBodyTooLargeError');
    expect(error.name).toBe('RequestBodyTooLargeError');
    expect(error.message).toBe('Request body is too large.');
  });

  it('HostIntelligenceAuthorityError preserves _tag, name, code, message, and instanceof', () => {
    const error = new HostIntelligenceAuthorityError({
      code: 'revoked-authority',
      message: 'Session revoked.',
    });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(HostIntelligenceAuthorityError);
    expect(error._tag).toBe('HostIntelligenceAuthorityError');
    expect(error.name).toBe('HostIntelligenceAuthorityError');
    expect(error.code).toBe('revoked-authority');
    expect(error.message).toBe('Session revoked.');
  });

  it('ScriptCompileError keeps SyntaxError tag and name', () => {
    const error = new ScriptCompileError({ message: 'Unexpected token' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ScriptCompileError);
    expect(error._tag).toBe('SyntaxError');
    expect(error.name).toBe('SyntaxError');
    expect(error.message).toBe('Unexpected token');
  });

  it('LimitReached derives message from kind', () => {
    const timeout = new LimitReached({ kind: 'timeout' });
    const aborted = new LimitReached({ kind: 'aborted' });
    expect(timeout).toBeInstanceOf(Error);
    expect(timeout).toBeInstanceOf(LimitReached);
    expect(timeout._tag).toBe('LimitReached');
    expect(timeout.name).toBe('LimitReached');
    expect(timeout.kind).toBe('timeout');
    expect(timeout.message).toBe('Script exceeded its deadline.');
    expect(aborted.kind).toBe('aborted');
    expect(aborted.message).toBe('Script was aborted.');
  });

  it('NonVotingNotice preserves _tag, name, message, and instanceof', () => {
    const error = new NonVotingNotice();
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(NonVotingNotice);
    expect(error._tag).toBe('NonVotingNotice');
    expect(error.name).toBe('NonVotingNotice');
    expect(error.message).toBe('Trusted C9 genesis unavailable; remaining non-voting');
  });

  it('AutomaticRecoveryTimeoutError preserves _tag, name, lifecycleReason, message, and instanceof', () => {
    const error = new AutomaticRecoveryTimeoutError();
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AutomaticRecoveryTimeoutError);
    expect(error._tag).toBe('AutomaticRecoveryTimeoutError');
    expect(error.name).toBe('AutomaticRecoveryTimeoutError');
    expect(error.lifecycleReason).toBe('recovery_timeout');
    expect(error.message).toBe('Automatic session recovery timed out');
  });

  it('TargetedHold carries remounted session ids', () => {
    const remounted = new Set(['s1', 's2']);
    const error = new TargetedHold({ remounted });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(TargetedHold);
    expect(error._tag).toBe('TargetedHold');
    expect(error.name).toBe('TargetedHold');
    expect(error.remounted).toBe(remounted);
  });

  it('PackageReloadDeferredError preserves _tag, name, message, and instanceof', () => {
    const error = new PackageReloadDeferredError({ message: 'Deferred.' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PackageReloadDeferredError);
    expect(error._tag).toBe('PackageReloadDeferredError');
    expect(error.name).toBe('PackageReloadDeferredError');
    expect(error.message).toBe('Deferred.');
  });

  it('WebPluginManifestError (exported via webBuilder) formats message with default and explicit field', () => {
    const defaultField = new WebPluginManifestError({
      packageDir: '/tmp/pkg',
      detail: 'bad manifest.',
    });
    expect(defaultField).toBeInstanceOf(Error);
    expect(defaultField).toBeInstanceOf(WebPluginManifestError);
    expect(defaultField._tag).toBe('WebPluginManifestError');
    expect(defaultField.name).toBe('WebPluginManifestError');
    expect(defaultField.packageDir).toBe('/tmp/pkg');
    expect(defaultField.detail).toBe('bad manifest.');
    expect(defaultField.field).toBeUndefined();
    expect(defaultField.message).toBe('poWeb manifest in /tmp/pkg: bad manifest.');

    const nativeField = new WebPluginManifestError({
      packageDir: '/tmp/pkg',
      detail: 'bad native manifest.',
      field: 'poNative',
    });
    expect(nativeField.field).toBe('poNative');
    expect(nativeField.message).toBe('poNative manifest in /tmp/pkg: bad native manifest.');
  });
});
