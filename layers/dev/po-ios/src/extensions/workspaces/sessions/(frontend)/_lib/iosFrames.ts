import type { IosFrameReply } from '../../../../../types/iosUi';

/** Serial visible-reader polling. Late replies after cleanup are never delivered. */
export function pollIosFrames(
  fetchFrame: (since?: string) => Promise<IosFrameReply>,
  receive: (reply: IosFrameReply) => void,
  t: (key: string, fallback: string) => string = (_key, fallback) => fallback,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hash: string | undefined;
  let errors = 0;
  const tick = async () => {
    let reply: IosFrameReply;
    try {
      reply = await fetchFrame(hash);
    } catch {
      reply = { state: 'error', message: t('ios.ui.couldNotReachTheSimulator', 'Could not reach the simulator.') };
    }
    if (stopped) return;
    if (reply.state === 'ok') {
      hash = reply.hash;
      errors = 0;
    } else if (reply.state === 'unchanged') {
      errors = 0;
    } else if (reply.state === 'error') {
      hash = undefined;
    }
    receive(reply);
    if (reply.state !== 'released' && reply.state !== 'capture-unavailable') {
      const wait = reply.state === 'error' ? Math.min(6_000, 750 * 2 ** errors) : 750;
      if (reply.state === 'error') errors += 1;
      timer = setTimeout(() => void tick(), wait);
    }
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
