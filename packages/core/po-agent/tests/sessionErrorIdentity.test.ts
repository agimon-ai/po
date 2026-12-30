import { describe, expect, it } from 'vitest';

import {
  ConversationBusy,
  ConversationIdle,
  ReadAfterWrite,
  ReadOnlySession,
  SessionFailed,
  StorageRequestError,
} from '../src/exports';
import type { ConversationId } from '../src/services/session/types';

describe('@agimon-ai/po-agent session error identity', () => {
  it('preserves ReadAfterWrite identity, operation, message, and JSON shape', () => {
    const err = new ReadAfterWrite({ operation: 'Tx.task()' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ReadAfterWrite);
    expect(err._tag).toBe('ReadAfterWrite');
    expect(err.name).toBe('ReadAfterWrite');
    expect(err.operation).toBe('Tx.task()');
    expect(err.message).toBe('Tx.task() cannot read tables after the first table write');
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'ReadAfterWrite',
      operation: 'Tx.task()',
    });
  });

  it('preserves StorageRequestError identity, message, and JSON shape', () => {
    const err = new StorageRequestError({ message: 'Invalid storage cursor' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(StorageRequestError);
    expect(err._tag).toBe('StorageRequestError');
    expect(err.name).toBe('StorageRequestError');
    expect(err.message).toBe('Invalid storage cursor');
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'StorageRequestError',
      message: 'Invalid storage cursor',
    });
  });

  it('preserves SessionFailed identity, cause, and message', () => {
    const cause = new Error('disk full');
    const err = new SessionFailed({ cause });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(SessionFailed);
    expect(err._tag).toBe('SessionFailed');
    expect(err.name).toBe('SessionFailed');
    expect(err.cause).toBe(cause);
    expect(err.message).toBe('Session failed after a storage error; close and reopen it');
  });

  it('preserves ReadOnlySession identity, what, and message', () => {
    const err = new ReadOnlySession({ what: 'running tasks' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ReadOnlySession);
    expect(err._tag).toBe('ReadOnlySession');
    expect(err.name).toBe('ReadOnlySession');
    expect(err.what).toBe('running tasks');
    expect(err.message).toBe('Read-only Harness: running tasks refused');
  });

  it('preserves ConversationBusy and ConversationIdle identity, conversationId, and message', () => {
    const conversationId = 1 as ConversationId;
    const busy = new ConversationBusy({ conversationId });
    expect(busy).toBeInstanceOf(Error);
    expect(busy).toBeInstanceOf(ConversationBusy);
    expect(busy._tag).toBe('ConversationBusy');
    expect(busy.name).toBe('ConversationBusy');
    expect(busy.conversationId).toBe(conversationId);
    expect(busy.message).toBe('Conversation 1 is busy');

    const idle = new ConversationIdle({ conversationId });
    expect(idle).toBeInstanceOf(Error);
    expect(idle).toBeInstanceOf(ConversationIdle);
    expect(idle._tag).toBe('ConversationIdle');
    expect(idle.name).toBe('ConversationIdle');
    expect(idle.conversationId).toBe(conversationId);
    expect(idle.message).toBe('Conversation 1 is idle');
  });
});
