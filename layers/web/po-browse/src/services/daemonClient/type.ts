import type {
  SessionView,
  SessionViewAction,
  SessionViewBrowser,
  SessionViewFrameFormat,
  SessionViewFrameResult,
  SessionViewInteractResult,
} from '@agimon-ai/po-browse-tool';

/** The live view's reader: in process, over the hub's one browse runtime. */
export interface DaemonClient {
  /** True in a container workspace, where a browser can never show a window. */
  readonly contained: boolean;
  /** Absent unless this session supports revocable push capture. */
  readonly subscribeFrames?: SessionView['subscribeFrames'];
  /** One owner's browsers, or undefined when the runtime is closing or the owner is malformed. */
  listBrowsers(owner: string, signal?: AbortSignal): Promise<SessionViewBrowser[] | undefined>;
  /** One frame of an owned page; `pageId` is opaque. `since` is the frame number the caller holds; jpeg only. */
  fetchFrame(
    owner: string,
    pageId: string,
    format: SessionViewFrameFormat,
    since?: number,
    signal?: AbortSignal,
  ): Promise<SessionViewFrameResult>;
  /** Closes one owned page; false when it is gone, foreign, or the runtime is closing. */
  closePage(owner: string, pageId: string): Promise<boolean>;
  /** One input from the person on an owned page; `closed` once the runtime is closing. */
  interact(
    owner: string,
    pageId: string,
    action: SessionViewAction,
    signal?: AbortSignal,
  ): Promise<SessionViewInteractResult>;
  /** Subscribes to activity invalidations for one owner; returns an idempotent unsubscribe. */
  subscribeActivity?(owner: string, listener: () => void): () => void;
}
