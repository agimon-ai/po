import { describe, expect, it } from 'vitest';

import { BrainInputError, BrainNotFoundError, BrainPromptConflict } from '../../../src/dataTypes/brainErrors';
import { HelpActivationError } from '../../../src/dataTypes/helpActivationError';
import { HelpSourceError } from '../../../src/dataTypes/helpSourceError';
import { PoHelpError } from '../../../src/dataTypes/poHelpError';
import { PO_HELP_ERROR_CODE } from '../../../src/schemas/helpService';

describe('po-help tagged errors', () => {
  it('brain error classes preserve tag, name, message, and instanceof', () => {
    const conflict = new BrainPromptConflict({ message: 'Stale prompt.' });
    expect(conflict).toBeInstanceOf(Error);
    expect(conflict).toBeInstanceOf(BrainPromptConflict);
    expect(conflict._tag).toBe('BrainPromptConflict');
    expect(conflict.name).toBe('BrainPromptConflict');
    expect(conflict.message).toBe('Stale prompt.');

    const input = new BrainInputError({ message: 'Bad input.' });
    expect(input).toBeInstanceOf(Error);
    expect(input).toBeInstanceOf(BrainInputError);
    expect(input._tag).toBe('BrainInputError');
    expect(input.name).toBe('BrainInputError');
    expect(input.message).toBe('Bad input.');

    const missing = new BrainNotFoundError({ message: 'Missing node.' });
    expect(missing).toBeInstanceOf(Error);
    expect(missing).toBeInstanceOf(BrainNotFoundError);
    expect(missing._tag).toBe('BrainNotFoundError');
    expect(missing.name).toBe('BrainNotFoundError');
    expect(missing.message).toBe('Missing node.');
  });

  it('HelpActivationError, HelpSourceError, and PoHelpError preserve identity and fields', () => {
    const act = new HelpActivationError({ message: 'Activation failed.' });
    expect(act).toBeInstanceOf(Error);
    expect(act).toBeInstanceOf(HelpActivationError);
    expect(act._tag).toBe('HelpActivationError');
    expect(act.name).toBe('HelpActivationError');
    expect(act.message).toBe('Activation failed.');

    const cause = Object.assign(new Error('boom'), { code: 'EACCES' });
    const src = new HelpSourceError({ message: 'Source failed.', cause });
    expect(src).toBeInstanceOf(Error);
    expect(src).toBeInstanceOf(HelpSourceError);
    expect(src._tag).toBe('HelpSourceError');
    expect(src.name).toBe('HelpSourceError');
    expect(src.message).toBe('Source failed.');
    expect(src.code).toBe('EACCES');

    const help = new PoHelpError({ code: PO_HELP_ERROR_CODE.disposed, message: 'Disposed.' });
    expect(help).toBeInstanceOf(Error);
    expect(help).toBeInstanceOf(PoHelpError);
    expect(help._tag).toBe('PoHelpError');
    expect(help.name).toBe('PoHelpError');
    expect(help.code).toBe(PO_HELP_ERROR_CODE.disposed);
    expect(help.message).toBe('Disposed.');
  });
});
