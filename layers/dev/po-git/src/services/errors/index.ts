import { PoGitExpectedError } from '../../dataTypes/gitErrors';
export function invalidRequest(message: string, recovery: string): PoGitExpectedError {
  return new PoGitExpectedError({ code: 'invalid_request', detail: message, retryable: false, recovery: recovery });
}
