import type { AuthorViewportCapabilityDescriptor } from './author';

export const authorChannelType = 'author_webmcp';

export interface AuthorRegisterMessage {
  alias: string;
  kind: 'register';
  generation: number;
}

export interface AuthorReleaseMessage {
  alias: string;
  kind: 'release';
  generation: number;
}
export interface AuthorCatalogMessage {
  alias: string;
  kind: 'catalog';
  generation: number;
  ownerToken: string;
  tools: AuthorViewportCapabilityDescriptor[];
}

export interface AuthorResultMessage {
  alias: string;
  kind: 'result';
  generation: number;
  ownerToken: string;
  catalogToken: string;
  requestId: string;
  result: unknown;
}

export interface AuthorCancelledMessage {
  alias: string;
  kind: 'cancelled';
  generation: number;
  ownerToken: string;
  catalogToken: string;
  requestId: string;
}

export type AuthorBrowserMessage =
  | AuthorRegisterMessage
  | AuthorReleaseMessage
  | AuthorCatalogMessage
  | AuthorResultMessage
  | AuthorCancelledMessage;

export interface AuthorAcceptedMessage {
  alias?: string;
  kind: 'accepted';
  generation: number;
  ownerToken: string;
  catalogToken?: string;
  leaseMs: number;
  canvases?: AuthorOpenCanvas[];
  bridgeScope?: 'host' | 'workspace';
}

export interface AuthorRequestMessage {
  alias?: string;
  kind: 'request';
  generation: number;
  ownerToken: string;
  catalogToken: string;
  requestId: string;
  name: string;
  arguments: Record<string, unknown>;
  canvases?: AuthorOpenCanvas[];
  bridgeScope?: 'host' | 'workspace';
}

export interface AuthorCancelMessage {
  alias?: string;
  kind: 'cancel';
  generation: number;
  ownerToken: string;
  catalogToken: string;
  requestId: string;
  canvases?: AuthorOpenCanvas[];
  bridgeScope?: 'host' | 'workspace';
}

export interface AuthorRejectedMessage {
  alias?: string;
  kind: 'rejected';
  reason: string;
  canvases?: AuthorOpenCanvas[];
  bridgeScope?: 'host' | 'workspace';
}

/** Direct-event frame carrying a session's open canvases from the API to the channel. */
export const authorCanvasesFrame = 'author_canvases';

/** Open canvases a conversation keeps; opening one more closes the least recently opened. */
export const AUTHOR_MAX_CANVASES = 32;

export interface AuthorOpenCanvas {
  alias: string;
  path: string;
  /** Canvas type for the path, a plugin type or a built-in kind. */
  type: string;
}

/** Every canvas the server still has open, oldest first. Browsers keep one tab per entry. */
export interface AuthorCanvasesMessage {
  kind: 'canvases';
  /** Owner of the paired bridge method. Older channel snapshots omit this hint. */
  bridgeScope?: 'host' | 'workspace';
  canvases: AuthorOpenCanvas[];
}

export type AuthorHubMessage =
  | AuthorAcceptedMessage
  | AuthorRequestMessage
  | AuthorCancelMessage
  | AuthorRejectedMessage
  | AuthorCanvasesMessage;

export interface AuthorWebView {
  activation: 'inactive' | 'active';
  capabilityCount: number;
}
