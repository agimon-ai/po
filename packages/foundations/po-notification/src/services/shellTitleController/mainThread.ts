import type { ShellTitleController } from '../../types/notifications';

export const BRAILLE_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
export const TITLE_FRAME_INTERVAL_MS = 80;

/** Animates on the main thread, for hosts where a worker could not be started. */
export function createMainThreadTitleController(): ShellTitleController {
  let frameIndex = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stopAnimation = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    frameIndex = 0;
  };

  return {
    set(title, write) {
      stopAnimation();
      write(title);
    },
    start(title, write) {
      stopAnimation();
      const render = () => {
        write(`${BRAILLE_FRAMES[frameIndex % BRAILLE_FRAMES.length]} ${title}`);
        frameIndex += 1;
      };
      render();
      timer = setInterval(render, TITLE_FRAME_INTERVAL_MS);
    },
    stop(title, write) {
      stopAnimation();
      write(title);
    },
    dispose(title, write) {
      stopAnimation();
      write(title);
    },
  };
}
