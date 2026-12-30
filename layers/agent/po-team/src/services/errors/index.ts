import { PoTeamExpectedError } from '../../dataTypes/teamErrors';
export function invalidRequest(message: string, recovery: string): PoTeamExpectedError {
  return new PoTeamExpectedError({ code: 'invalid_request', detail: message, retryable: false, recovery });
}
