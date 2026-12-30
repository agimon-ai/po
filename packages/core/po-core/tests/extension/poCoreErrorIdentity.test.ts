import { ApprovalPendingError } from '@agimon-ai/po-core/approval';
import {
  isPoHeadlessPromptAdmissionError,
  isPoHeadlessToolBusyError,
  isPoImageGenerationError,
  isPoSessionSetupError,
  PoHeadlessPromptAdmissionError,
  PoHeadlessStartupReadinessError,
  PoHeadlessToolBusyError,
  PoImageGenerationError,
  PoSessionSetupError,
} from '@agimon-ai/po-core/headless';
import { PoComputerUseHostError, PoHubParentUnavailableError } from '@agimon-ai/po-core/hubChannel';
import { FileTooLargeError } from '@agimon-ai/po-core/platform';
import { PoPluginCallError } from '@agimon-ai/po-core/pluginProtocol';
import { PoServerManifestError } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it } from 'vitest';

import {
  ExclusiveRetirementIncompleteError,
  ReportedReloadFailure,
  SiblingRegistryConflict,
} from '../../src/dataTypes/serverScopeErrors';

describe('po-core tagged error identity', () => {
  it('preserves ApprovalPendingError identity and fields', () => {
    const err = new ApprovalPendingError({
      approvalId: 'appr-1',
      message: 'Waiting for approval.',
      waitForDecision: true,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ApprovalPendingError);
    expect(err._tag).toBe('ApprovalPendingError');
    expect(err.name).toBe('ApprovalPendingError');
    expect(err.approvalId).toBe('appr-1');
    expect(err.message).toBe('Waiting for approval.');
    expect(err.waitForDecision).toBe(true);
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'ApprovalPendingError',
      approvalId: 'appr-1',
      message: 'Waiting for approval.',
      waitForDecision: true,
    });
  });

  it('preserves PoHeadlessPromptAdmissionError and PoHeadlessStartupReadinessError hierarchy and predicates', () => {
    const cause = new Error('provider unavailable');
    const admission = new PoHeadlessPromptAdmissionError({ cause });
    expect(admission).toBeInstanceOf(Error);
    expect(admission).toBeInstanceOf(PoHeadlessPromptAdmissionError);
    expect(admission._tag).toBe('PoHeadlessPromptAdmissionError');
    expect(admission.name).toBe('PoHeadlessPromptAdmissionError');
    expect(admission.message).toBe('provider unavailable');
    expect(admission.cause).toBe(cause);
    expect(isPoHeadlessPromptAdmissionError(admission)).toBe(true);

    const startup = new PoHeadlessStartupReadinessError({ reason: 'provider' });
    expect(startup).toBeInstanceOf(Error);
    expect(startup).toBeInstanceOf(PoHeadlessPromptAdmissionError);
    expect(startup).toBeInstanceOf(PoHeadlessStartupReadinessError);
    expect(startup._tag).toBe('PoHeadlessStartupReadinessError');
    expect(startup.name).toBe('PoHeadlessStartupReadinessError');
    expect(startup.code).toBe('PO_STARTUP_NOT_READY');
    expect(startup.reason).toBe('provider');
    expect(startup.lifecycleReason).toBe('provider_not_ready');
    expect(startup.retryable).toBe(true);
    expect(startup.message).toBe('Required provider is not ready. Retry session startup.');
    expect(isPoHeadlessPromptAdmissionError(startup)).toBe(true);

    const selection = new PoHeadlessStartupReadinessError({ reason: 'selection' });
    expect(selection.retryable).toBe(false);
    expect(selection.lifecycleReason).toBe('profile_not_applied');
    expect(JSON.parse(JSON.stringify(startup))).toMatchObject({
      _tag: 'PoHeadlessStartupReadinessError',
      code: 'PO_STARTUP_NOT_READY',
      reason: 'provider',
      lifecycleReason: 'provider_not_ready',
      retryable: true,
    });
  });

  it('preserves PoSessionSetupError, PoHeadlessToolBusyError, and PoImageGenerationError identity', () => {
    const setup = new PoSessionSetupError({ message: 'Configure a model.' });
    expect(setup).toBeInstanceOf(Error);
    expect(setup).toBeInstanceOf(PoSessionSetupError);
    expect(setup._tag).toBe('PoSessionSetupError');
    expect(setup.name).toBe('PoSessionSetupError');
    expect(setup.message).toBe('Configure a model.');
    expect(isPoSessionSetupError(setup)).toBe(true);

    const busy = new PoHeadlessToolBusyError();
    expect(busy).toBeInstanceOf(Error);
    expect(busy).toBeInstanceOf(PoHeadlessToolBusyError);
    expect(busy._tag).toBe('PoHeadlessToolBusyError');
    expect(busy.name).toBe('PoHeadlessToolBusyError');
    expect(busy.message).toBe('An operation is already running');
    expect(isPoHeadlessToolBusyError(busy)).toBe(true);

    const image = new PoImageGenerationError({
      requestId: 'req_123',
      failure: { kind: 'usage_limit_exceeded', limitId: 'image_gen', resetsAt: 1700000000 },
    });
    expect(image).toBeInstanceOf(Error);
    expect(image).toBeInstanceOf(PoImageGenerationError);
    expect(image._tag).toBe('PoImageGenerationError');
    expect(image.name).toBe('PoImageGenerationError');
    expect(image.message).toBe('Image generation quota reached.');
    expect(image.requestId).toBe('req_123');
    expect(isPoImageGenerationError(image)).toBe(true);
    expect(JSON.parse(JSON.stringify(image))).toMatchObject({
      _tag: 'PoImageGenerationError',
      requestId: 'req_123',
      failure: { kind: 'usage_limit_exceeded', limitId: 'image_gen', resetsAt: 1700000000 },
    });
  });

  it('preserves hub channel, platform file, plugin protocol, and server manifest errors', () => {
    const host = new PoComputerUseHostError({
      code: 'stale_request',
      message: 'Fence refused.',
      details: { preExecution: true, authoritativeNextSequence: 2 },
    });
    expect(host).toBeInstanceOf(Error);
    expect(host).toBeInstanceOf(PoComputerUseHostError);
    expect(host._tag).toBe('PoComputerUseHostError');
    expect(host.name).toBe('PoComputerUseHostError');
    expect(host.code).toBe('stale_request');
    expect(host.details).toEqual({ preExecution: true, authoritativeNextSequence: 2 });
    expect(JSON.parse(JSON.stringify(host))).toMatchObject({
      _tag: 'PoComputerUseHostError',
      code: 'stale_request',
      message: 'Fence refused.',
      details: { preExecution: true, authoritativeNextSequence: 2 },
    });

    const parent = new PoHubParentUnavailableError();
    expect(parent).toBeInstanceOf(Error);
    expect(parent).toBeInstanceOf(PoHubParentUnavailableError);
    expect(parent._tag).toBe('PoHubParentUnavailableError');
    expect(parent.name).toBe('PoHubParentUnavailableError');
    expect(parent.message).toBe('The parent session is no longer in the expected workspace.');

    const tooLarge = new FileTooLargeError({ filePath: '/tmp/big.bin', maxBytes: 1024 });
    expect(tooLarge).toBeInstanceOf(Error);
    expect(tooLarge).toBeInstanceOf(FileTooLargeError);
    expect(tooLarge._tag).toBe('FileTooLargeError');
    expect(tooLarge.name).toBe('FileTooLargeError');
    expect(tooLarge.message).toBe('File exceeds 1024 byte read limit: /tmp/big.bin');

    const pluginCall = new PoPluginCallError({ code: 'INVALID_CALL', message: 'Bad call.' });
    expect(pluginCall).toBeInstanceOf(Error);
    expect(pluginCall).toBeInstanceOf(PoPluginCallError);
    expect(pluginCall._tag).toBe('PoPluginCallError');
    expect(pluginCall.name).toBe('PoPluginCallError');
    expect(pluginCall.code).toBe('INVALID_CALL');
    expect(pluginCall.message).toBe('Bad call.');

    const manifest = new PoServerManifestError({ packageDir: '/pkg', detail: 'missing dist' });
    expect(manifest).toBeInstanceOf(Error);
    expect(manifest).toBeInstanceOf(PoServerManifestError);
    expect(manifest._tag).toBe('PoServerManifestError');
    expect(manifest.name).toBe('PoServerManifestError');
    expect(manifest.message).toBe('poServer manifest in /pkg: missing dist');
  });

  it('preserves server scope error identities', () => {
    const conflict = new SiblingRegistryConflict({ message: 'Stale candidate transaction' });
    expect(conflict).toBeInstanceOf(Error);
    expect(conflict).toBeInstanceOf(SiblingRegistryConflict);
    expect(conflict._tag).toBe('SiblingRegistryConflict');
    expect(conflict.name).toBe('SiblingRegistryConflict');
    expect(conflict.message).toBe('Stale candidate transaction');

    const reload = new ReportedReloadFailure({ message: 'reload failed' });
    expect(reload).toBeInstanceOf(Error);
    expect(reload).toBeInstanceOf(ReportedReloadFailure);
    expect(reload._tag).toBe('ReportedReloadFailure');
    expect(reload.name).toBe('ReportedReloadFailure');
    expect(reload.message).toBe('reload failed');

    const retire = new ExclusiveRetirementIncompleteError({ packageName: '@agimon-ai/demo' });
    expect(retire).toBeInstanceOf(Error);
    expect(retire).toBeInstanceOf(ExclusiveRetirementIncompleteError);
    expect(retire._tag).toBe('ExclusiveRetirementIncompleteError');
    expect(retire.name).toBe('ExclusiveRetirementIncompleteError');
    expect(retire.message).toBe('ExclusiveRetirementIncompleteError: Generation still held: @agimon-ai/demo');
  });
});
