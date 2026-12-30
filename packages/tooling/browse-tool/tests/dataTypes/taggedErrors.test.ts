import { describe, expect, it } from 'vitest';

import { BoundBrowserError } from '../../src/dataTypes/boundBrowserErrors.js';
import { BrowserLaunchBusyError, RecordingAdmissionError } from '../../src/dataTypes/browserServiceErrors.js';
import { BrowserSessionConflictError } from '../../src/dataTypes/BrowserSessionConflictError.js';
import { ExtensionTargetRecoveringError, ExtensionTaskTimeoutError } from '../../src/dataTypes/extensionTaskErrors.js';
import { TransportConnectionError as HttpTransportConnectionError } from '../../src/dataTypes/httpTransportErrors.js';
import { LinkRejectedError } from '../../src/dataTypes/LinkRejectedError.js';
import { SensitiveInputError } from '../../src/dataTypes/SensitiveInputError.js';
import { ToolExecutionError, UnknownToolError } from '../../src/dataTypes/serverErrors.js';
import { SkipTestError } from '../../src/dataTypes/SkipTestError.js';
import {
  SpecBundlerBuildError,
  SpecBundlerIoError,
  SpecBundlerNoOutputError,
} from '../../src/dataTypes/specBundlerErrors.js';
import { TransportConnectionError as StdioTransportConnectionError } from '../../src/dataTypes/stdioTransportErrors.js';

describe('browse-tool Effect tagged errors', () => {
  it('preserves BoundBrowserError identity and fields', () => {
    const err = new BoundBrowserError({ reason: 'browser_profile_invalid', message: 'invalid profile' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(BoundBrowserError);
    expect(err._tag).toBe('BoundBrowserError');
    expect(err.name).toBe('BoundBrowserError');
    expect(err.reason).toBe('browser_profile_invalid');
    expect(err.message).toBe('invalid profile');
    const serialized = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(serialized._tag).toBe('BoundBrowserError');
    expect(serialized.reason).toBe('browser_profile_invalid');
    expect(serialized.message).toBe('invalid profile');
  });

  it('preserves RecordingAdmissionError and BrowserLaunchBusyError identity and fields', () => {
    const admission = new RecordingAdmissionError({ statusCode: 429, code: 'max-active-recordings', message: 'limit' });
    expect(admission).toBeInstanceOf(Error);
    expect(admission).toBeInstanceOf(RecordingAdmissionError);
    expect(admission._tag).toBe('RecordingAdmissionError');
    expect(admission.name).toBe('RecordingAdmissionError');
    expect(admission.statusCode).toBe(429);
    expect(admission.code).toBe('max-active-recordings');
    expect(admission.message).toBe('limit');

    const busy = new BrowserLaunchBusyError({ profileName: 'default', timeoutMs: 5000 });
    expect(busy).toBeInstanceOf(Error);
    expect(busy).toBeInstanceOf(BrowserLaunchBusyError);
    expect(busy._tag).toBe('BrowserLaunchBusyError');
    expect(busy.name).toBe('BrowserLaunchBusyError');
    expect(busy.profileName).toBe('default');
    expect(busy.timeoutMs).toBe(5000);
    expect(busy.message).toContain('default');
    expect(busy.message).toContain('5000ms');
  });

  it('preserves BrowserSessionConflictError identity and fields', () => {
    const err = new BrowserSessionConflictError({ message: 'conflict', pid: 42, userDataDir: '/tmp/profile' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(BrowserSessionConflictError);
    expect(err._tag).toBe('BrowserSessionConflictError');
    expect(err.name).toBe('BrowserSessionConflictError');
    expect(err.pid).toBe(42);
    expect(err.userDataDir).toBe('/tmp/profile');
    expect(err.message).toBe('conflict');
  });

  it('preserves ExtensionTaskTimeoutError and ExtensionTargetRecoveringError identity and derived getters', () => {
    const timeout = new ExtensionTaskTimeoutError({ message: 'timed out', targetKey: 'page-1', retryAfterMs: 0 });
    expect(timeout).toBeInstanceOf(Error);
    expect(timeout).toBeInstanceOf(ExtensionTaskTimeoutError);
    expect(timeout._tag).toBe('ExtensionTaskTimeoutError');
    expect(timeout.name).toBe('ExtensionTaskTimeoutError');
    expect(timeout.code).toBe('BROWSER_EXTENSION_TASK_TIMEOUT');
    expect(timeout.retryable).toBe(true);
    expect(timeout.targetState).toBe('recovery_required');

    const timeoutNoTarget = new ExtensionTaskTimeoutError({
      message: 'timed out',
      targetKey: undefined,
      retryAfterMs: 100,
    });
    expect(timeoutNoTarget.retryable).toBe(false);
    expect(timeoutNoTarget.targetState).toBe('timed_out');

    const recovering = new ExtensionTargetRecoveringError({ targetKey: 'page-1' });
    expect(recovering).toBeInstanceOf(Error);
    expect(recovering).toBeInstanceOf(ExtensionTargetRecoveringError);
    expect(recovering._tag).toBe('ExtensionTargetRecoveringError');
    expect(recovering.name).toBe('ExtensionTargetRecoveringError');
    expect(recovering.code).toBe('BROWSER_EXTENSION_TARGET_RECOVERING');
    expect(recovering.retryable).toBe(true);
    expect(recovering.targetState).toBe('recovery_required');
    expect(recovering.retryAfterMs).toBe(0);
    expect(recovering.message).toContain('requires recovery');

    const legacy = new ExtensionTargetRecoveringError({ targetKey: 'page-1', legacyRetryAfterMs: 250 });
    expect(legacy.targetState).toBe('recovering');
    expect(legacy.retryAfterMs).toBe(250);
    expect(legacy.message).toContain('250ms');
  });

  it('preserves HTTP and stdio TransportConnectionError identity and fields', () => {
    const cause = new Error('EADDRINUSE');
    const httpErr = new HttpTransportConnectionError({ message: 'http failed', cause });
    expect(httpErr).toBeInstanceOf(Error);
    expect(httpErr).toBeInstanceOf(HttpTransportConnectionError);
    expect(httpErr._tag).toBe('TransportConnectionError');
    expect(httpErr.name).toBe('TransportConnectionError');
    expect(httpErr.code).toBe('TRANSPORT_CONNECTION_ERROR');
    expect(httpErr.recovery).toContain('HTTP');
    expect(httpErr.cause).toBe(cause);

    const stdioErr = new StdioTransportConnectionError({ message: 'stdio failed', cause });
    expect(stdioErr).toBeInstanceOf(Error);
    expect(stdioErr).toBeInstanceOf(StdioTransportConnectionError);
    expect(stdioErr._tag).toBe('TransportConnectionError');
    expect(stdioErr.name).toBe('TransportConnectionError');
    expect(stdioErr.code).toBe('TRANSPORT_CONNECTION_ERROR');
    expect(stdioErr.recovery).toContain('stdio');
    expect(stdioErr.cause).toBe(cause);
  });

  it('preserves LinkRejectedError and SensitiveInputError identity and fields', () => {
    const linkErr = new LinkRejectedError();
    expect(linkErr).toBeInstanceOf(Error);
    expect(linkErr).toBeInstanceOf(LinkRejectedError);
    expect(linkErr._tag).toBe('LinkRejectedError');
    expect(linkErr.name).toBe('LinkRejectedError');
    expect(linkErr.message).toContain('Browse link rejected');

    const sensitive = new SensitiveInputError({ message: 'safe message' });
    expect(sensitive).toBeInstanceOf(Error);
    expect(sensitive).toBeInstanceOf(SensitiveInputError);
    expect(sensitive._tag).toBe('SensitiveInputError');
    expect(sensitive.name).toBe('SensitiveInputError');
    expect(sensitive.message).toBe('safe message');
    const serialized = JSON.parse(JSON.stringify(sensitive)) as Record<string, unknown>;
    expect(serialized._tag).toBe('SensitiveInputError');
    expect(serialized.message).toBe('safe message');
  });

  it('preserves UnknownToolError and ToolExecutionError identity and fields', () => {
    const unknown = new UnknownToolError({ toolName: 'missing_tool', availableTools: ['a', 'b'] });
    expect(unknown).toBeInstanceOf(Error);
    expect(unknown).toBeInstanceOf(UnknownToolError);
    expect(unknown._tag).toBe('UnknownToolError');
    expect(unknown.name).toBe('UnknownToolError');
    expect(unknown.code).toBe('UNKNOWN_TOOL');
    expect(unknown.availableTools).toEqual(['a', 'b']);
    expect(unknown.message).toContain('missing_tool');
    const serializedUnknown = JSON.parse(JSON.stringify(unknown)) as Record<string, unknown>;
    expect(serializedUnknown._tag).toBe('UnknownToolError');
    expect(serializedUnknown.toolName).toBe('missing_tool');

    const cause = new Error('inner');
    const exec = new ToolExecutionError({ toolName: 'click', detail: 'boom', cause });
    expect(exec).toBeInstanceOf(Error);
    expect(exec).toBeInstanceOf(ToolExecutionError);
    expect(exec._tag).toBe('ToolExecutionError');
    expect(exec.name).toBe('ToolExecutionError');
    expect(exec.code).toBe('TOOL_EXECUTION_ERROR');
    expect(exec.toolName).toBe('click');
    expect(exec.recovery).toBe('Check tool inputs and try again.');
    expect(exec.message).toBe("Tool execution failed for 'click': boom");
    expect(exec.cause).toBe(cause);
    const serializedExec = JSON.parse(JSON.stringify(exec)) as Record<string, unknown>;
    expect(serializedExec._tag).toBe('ToolExecutionError');
    expect(serializedExec.toolName).toBe('click');
  });

  it('preserves SkipTestError identity and fields', () => {
    const withReason = new SkipTestError({ reason: 'not supported' });
    expect(withReason).toBeInstanceOf(Error);
    expect(withReason).toBeInstanceOf(SkipTestError);
    expect(withReason._tag).toBe('SkipTestError');
    expect(withReason.name).toBe('SkipTestError');
    expect(withReason.isSkip).toBe(true);
    expect(withReason.message).toBe('not supported');

    const defaultReason = new SkipTestError({});
    expect(defaultReason.message).toBe('Skipped');
  });

  it('preserves SpecBundler error classes identity and fields', () => {
    const cause = new Error('io');
    const build = new SpecBundlerBuildError({ specPath: '/a/b/foo.spec.ts', buildErrors: 'syntax', cause });
    expect(build).toBeInstanceOf(Error);
    expect(build).toBeInstanceOf(SpecBundlerBuildError);
    expect(build._tag).toBe('SpecBundlerBuildError');
    expect(build.name).toBe('SpecBundlerBuildError');
    expect(build.code).toBe('SPEC_BUNDLER_BUILD_FAILED');
    expect(build.message).toContain('foo.spec.ts');
    expect(build.cause).toBe(cause);

    const noOut = new SpecBundlerNoOutputError({ specPath: '/a/b/foo.spec.ts', stderr: 'empty' });
    expect(noOut).toBeInstanceOf(Error);
    expect(noOut).toBeInstanceOf(SpecBundlerNoOutputError);
    expect(noOut._tag).toBe('SpecBundlerNoOutputError');
    expect(noOut.name).toBe('SpecBundlerNoOutputError');
    expect(noOut.code).toBe('SPEC_BUNDLER_NO_OUTPUT');
    expect(noOut.message).toContain('empty');

    const io = new SpecBundlerIoError({ operation: 'mkdir', targetPath: '/tmp/out', cause });
    expect(io).toBeInstanceOf(Error);
    expect(io).toBeInstanceOf(SpecBundlerIoError);
    expect(io._tag).toBe('SpecBundlerIoError');
    expect(io.name).toBe('SpecBundlerIoError');
    expect(io.code).toBe('SPEC_BUNDLER_IO_FAILED');
    expect(io.message).toBe('mkdir at "/tmp/out"');
    expect(io.cause).toBe(cause);
  });
});
