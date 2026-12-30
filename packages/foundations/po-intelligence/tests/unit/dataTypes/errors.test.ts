import { describe, expect, it } from 'vitest';

import { IntelligenceAuthorityError } from '../../../src/dataTypes/authorityErrors';
import { IntelligenceNamespaceError } from '../../../src/dataTypes/intelligenceNamespaceErrors';
import { ObjectiveBookError, ObjectiveRevisionError, TrialEnd } from '../../../src/dataTypes/objectiveBookErrors';

describe('po-intelligence tagged errors', () => {
  it('IntelligenceAuthorityError preserves tag, name, code, message, instanceof, and JSON shape', () => {
    const err = new IntelligenceAuthorityError({ code: 'revoked-authority', message: 'Authority revoked.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(IntelligenceAuthorityError);
    expect(err._tag).toBe('IntelligenceAuthorityError');
    expect(err.name).toBe('IntelligenceAuthorityError');
    expect(err.code).toBe('revoked-authority');
    expect(err.message).toBe('Authority revoked.');
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'IntelligenceAuthorityError',
      code: 'revoked-authority',
      message: 'Authority revoked.',
    });
  });

  it('IntelligenceNamespaceError preserves tag, name, code, message, instanceof, and JSON shape', () => {
    const err = new IntelligenceNamespaceError({ code: 'invalid-input', message: 'Bad input.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(IntelligenceNamespaceError);
    expect(err._tag).toBe('IntelligenceNamespaceError');
    expect(err.name).toBe('IntelligenceNamespaceError');
    expect(err.code).toBe('invalid-input');
    expect(err.message).toBe('Bad input.');
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'IntelligenceNamespaceError',
      code: 'invalid-input',
      message: 'Bad input.',
    });
  });

  it('ObjectiveRevisionError, ObjectiveBookError, and TrialEnd preserve identity and derived messages', () => {
    const rev = new ObjectiveRevisionError({ current: 4 });
    expect(rev).toBeInstanceOf(Error);
    expect(rev).toBeInstanceOf(ObjectiveRevisionError);
    expect(rev._tag).toBe('ObjectiveRevisionError');
    expect(rev.name).toBe('ObjectiveRevisionError');
    expect(rev.current).toBe(4);
    expect(rev.message).toContain('Review the current version');

    const book = new ObjectiveBookError({ fault: 'invalid', detail: 'Bad detail.' });
    expect(book).toBeInstanceOf(Error);
    expect(book).toBeInstanceOf(ObjectiveBookError);
    expect(book._tag).toBe('ObjectiveBookError');
    expect(book.name).toBe('ObjectiveBookError');
    expect(book.fault).toBe('invalid');
    expect(book.detail).toBe('Bad detail.');
    expect(book.message).toBe('This objective is not valid. Bad detail.');

    const plain = new ObjectiveBookError({ fault: 'missing' });
    expect(plain.message).toBe('This objective does not exist.');

    const trial = new TrialEnd();
    expect(trial).toBeInstanceOf(Error);
    expect(trial).toBeInstanceOf(TrialEnd);
    expect(trial._tag).toBe('TrialEnd');
    expect(trial.name).toBe('TrialEnd');
  });
});
