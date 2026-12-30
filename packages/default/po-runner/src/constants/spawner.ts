export const SHELL = '/bin/bash';
/** Allow the supervisor's final pipe bytes to arrive after its exit event. */
export const EXIT_OUTPUT_DRAIN_MS = 250;
/** An inherited writer must not keep an exited native command draining indefinitely. */
export const MAX_EXIT_DRAIN_CHARS = 8 * 1024 * 1024;
