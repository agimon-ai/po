import { describe, expect, it } from 'vitest';

import { CloudSignedOutError } from '../src/dataTypes/cloudSignedOutError';
import { DeviceSignInError } from '../src/dataTypes/deviceSignInError';
import { HostLinkApiUnavailable, HostLinkConfirmationNeeded } from '../src/dataTypes/hostLinkErrors';
import { NativeReleaseError } from '../src/dataTypes/nativeReleaseError';
import { RelayLinkError } from '../src/dataTypes/relayLinkError';
import { RelayTransportError } from '../src/dataTypes/relayTransportError';
import { SealedChannelRetiredError, UnterminatedExchangeAbortError } from '../src/dataTypes/remoteHttpErrors';

describe('po-native error identity', () => {
  it('CloudSignedOutError exposes _tag, name, message, and instanceof', () => {
    const err = new CloudSignedOutError();
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(CloudSignedOutError);
    expect(err._tag).toBe('CloudSignedOutError');
    expect(err.name).toBe('CloudSignedOutError');
    expect(err.message).toContain('Po Cloud');
  });

  it('DeviceSignInError exposes _tag, name, code, message, and instanceof', () => {
    const err = new DeviceSignInError({ message: 'Not paired.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(DeviceSignInError);
    expect(err._tag).toBe('DeviceSignInError');
    expect(err.name).toBe('DeviceSignInError');
    expect(err.code).toBe('device_sign_in');
    expect(err.message).toBe('Not paired.');
  });

  it('HostLinkApiUnavailable exposes _tag, name, phoneUUID, message, and instanceof', () => {
    const err = new HostLinkApiUnavailable({ phoneUUID: 'phone-1' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(HostLinkApiUnavailable);
    expect(err._tag).toBe('HostLinkApiUnavailable');
    expect(err.name).toBe('HostLinkApiUnavailable');
    expect(err.phoneUUID).toBe('phone-1');
    expect(err.message).toContain('host links');
  });

  it('HostLinkConfirmationNeeded exposes _tag, name, message, and instanceof', () => {
    const err = new HostLinkConfirmationNeeded({ message: 'Cancelled.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(HostLinkConfirmationNeeded);
    expect(err._tag).toBe('HostLinkConfirmationNeeded');
    expect(err.name).toBe('HostLinkConfirmationNeeded');
    expect(err.message).toBe('Cancelled.');
  });

  it('NativeReleaseError exposes _tag, name, message, and instanceof', () => {
    const err = new NativeReleaseError({ message: 'Release uncertain.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(NativeReleaseError);
    expect(err._tag).toBe('NativeReleaseError');
    expect(err.name).toBe('NativeReleaseError');
    expect(err.message).toBe('Release uncertain.');
  });

  it('RelayLinkError exposes _tag, name, code, message, and instanceof', () => {
    const err = new RelayLinkError();
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(RelayLinkError);
    expect(err._tag).toBe('RelayLinkError');
    expect(err.name).toBe('RelayLinkError');
    expect(err.code).toBe('relay_link');
    expect(err.message).toContain('Po Cloud');
  });

  it('RelayTransportError exposes _tag, name, message, code, and instanceof', () => {
    const err = new RelayTransportError({ message: 'Closed.', code: 'closed' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(RelayTransportError);
    expect(err._tag).toBe('RelayTransportError');
    expect(err.name).toBe('RelayTransportError');
    expect(err.message).toBe('Closed.');
    expect(err.code).toBe('closed');
  });

  it('SealedChannelRetiredError exposes _tag, name, code, message, cause, and instanceof', () => {
    const cause = new Error('hung');
    const err = new SealedChannelRetiredError({ message: 'Retired.', cause });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(SealedChannelRetiredError);
    expect(err._tag).toBe('SealedChannelRetiredError');
    expect(err.name).toBe('SealedChannelRetiredError');
    expect(err.code).toBe('sealed_channel_retired');
    expect(err.message).toBe('Retired.');
    expect(err.cause).toBe(cause);
  });

  it('UnterminatedExchangeAbortError exposes _tag, name, message, cause, and instanceof', () => {
    const cause = new Error('aborted');
    const err = new UnterminatedExchangeAbortError({ cause });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(UnterminatedExchangeAbortError);
    expect(err._tag).toBe('UnterminatedExchangeAbortError');
    expect(err.name).toBe('UnterminatedExchangeAbortError');
    expect(err.message).toBe('aborted');
    expect(err.cause).toBe(cause);

    const fallback = new UnterminatedExchangeAbortError({ cause: 'raw' });
    expect(fallback.message).toBe('Sealed HTTP exchange ignored abort.');
  });
});
