import type { AuthorHubMessage, AuthorWebView } from '../../../../../../types/webAuthor';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasValidCanvases(input: Record<string, unknown>): boolean {
  return (
    input.canvases === undefined ||
    (Array.isArray(input.canvases) &&
      input.canvases.every(
        (entry) => isRecord(entry) && typeof entry.alias === 'string' && typeof entry.path === 'string',
      ))
  );
}

/** Gates one Author hub frame for the web and native channels alike: a bridge message, a view, or nothing. */
export function parseAuthorHubMessage(input: unknown): AuthorHubMessage | AuthorWebView | null {
  if (!isRecord(input)) return null;
  if (
    (input.activation === 'active' || input.activation === 'inactive') &&
    Number.isSafeInteger(input.capabilityCount) &&
    (input.capabilityCount as number) >= 0
  ) {
    return input as unknown as AuthorWebView;
  }
  if (typeof input.kind !== 'string') return null;
  if (input.kind === 'rejected')
    return typeof input.reason === 'string' && hasValidCanvases(input) ? (input as unknown as AuthorHubMessage) : null;
  if (input.kind === 'canvases') {
    return Array.isArray(input.canvases) && hasValidCanvases(input) ? (input as unknown as AuthorHubMessage) : null;
  }
  if (!Number.isSafeInteger(input.generation) || typeof input.ownerToken !== 'string' || !hasValidCanvases(input))
    return null;
  if (input.kind === 'accepted') {
    return typeof input.leaseMs === 'number' &&
      (input.catalogToken === undefined || typeof input.catalogToken === 'string')
      ? (input as unknown as AuthorHubMessage)
      : null;
  }
  if (
    (input.kind === 'request' || input.kind === 'cancel') &&
    typeof input.catalogToken === 'string' &&
    typeof input.requestId === 'string'
  ) {
    if (input.kind === 'cancel') return input as unknown as AuthorHubMessage;
    return typeof input.name === 'string' && isRecord(input.arguments) ? (input as unknown as AuthorHubMessage) : null;
  }
  return null;
}
