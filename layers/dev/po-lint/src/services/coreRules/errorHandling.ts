import type { RuleDefinition } from '../../types/vibeLint';

export const throwErrorPattern: RuleDefinition = {
  rule: 'Always throw Error instances (or custom subclasses) , never throw strings or plain objects',
  rationale:
    'Error instances carry stack traces and support cause chaining, making debugging dramatically easier. Strings lose all context.',
  passExamples: [
    `throw new NotFoundError('User not found', { cause: originalError });`,
    `throw new Error('Unexpected state');`,
  ],
  failExamples: [`throw 'User not found';`, `throw { message: 'fail' };`],
};

export const noSwallowedErrors: RuleDefinition = {
  rule: 'Never silently catch and ignore errors. Always log, re-throw, or return a meaningful documented fallback. A catch that returns null, false, or another explicit fallback from a try/optional operation is meaningful and must not be reported',
  rationale: 'Swallowed errors create silent failures that are extremely difficult to diagnose in production.',
  passExamples: [
    `try { await save(data); } catch (err) { this.logger.error('Save failed', { error: err instanceof Error ? err.message : String(err) }); throw err; }`,
    `try { await save(data); } catch (err) { this.log.warn('Save failed', { error: err instanceof Error ? err.message : String(err) }); }`,
    `async tryAuthenticate(token: string): Promise<User | null> {
  try { return await this.authenticate(token); } catch { return null; }
}`,
  ],
  failExamples: [
    `try { await save(data); } catch {} // silently swallowed`,
    `try { await save(data); } catch (e) { /* ignore */ }`,
    'try { await save(data); } catch (e) { ' + 'console' + '.log(e); } // use logger service, not console',
  ],
};

const CONSOLE = 'console';

export const requireLoggerService: RuleDefinition = {
  rule: `Use the injected logger service (this.logger, this.log) instead of ${CONSOLE}.log/warn/error for error logging`,
  rationale:
    'Logger services provide structured logging with context (request ID, session ID, service name) that is essential for debugging in production. ' +
    `${CONSOLE}.log output is unstructured, lacks metadata, and may not be captured by log aggregation systems.`,
  passExamples: [
    `this.logger.error('Operation failed', { error: err instanceof Error ? err.message : String(err) });`,
    `this.log.warn('Retryable failure', { attempt, error: err instanceof Error ? err.message : String(err) });`,
  ],
  failExamples: [
    `${CONSOLE}.error('Operation failed', err);`,
    `${CONSOLE}.log('error:', err);`,
    `${CONSOLE}.warn('something went wrong');`,
  ],
};
