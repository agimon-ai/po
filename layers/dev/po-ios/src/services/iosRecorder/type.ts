import type { IosInvocation } from '../iosInvocation';
import type { LeaseKind } from '../poolStore/type';

/** A running screen recorder process. */
export interface RecorderProcess {
  /** Settles once the process is gone, with its exit code (null after a signal) and the end of its stderr. */
  readonly exited: Promise<{ readonly code: number | null; readonly stderr: string }>;
  /** Asks the recorder to finish its file (SIGINT). */
  interrupt(): void;
  /** Ends the recorder at once (SIGKILL); the file may be unplayable. */
  kill(): void;
}

export interface IosRecorderOptions {
  readonly invocation: IosInvocation;
  readonly spawn: (argv: readonly string[]) => RecorderProcess;
  /** The Po simulator device set, for `simctl --set`. */
  readonly deviceSet: string;
  /** The Swift helper, whose `record-screen` records a phone connected by USB. */
  readonly helperBinary: () => Promise<string>;
  /** The phone's name, which is how macOS lists its USB screen. */
  readonly deviceName: (udid: string) => Promise<string>;
  /** Test seams. */
  readonly now?: () => number;
  readonly earlyExitMs?: number;
  readonly finalizeMs?: number;
}

export interface RecordingStart {
  readonly udid: string;
  readonly kind: LeaseKind;
  /** A Po-generated path: an mp4 for a simulator, a QuickTime .mov for a phone. */
  readonly filePath: string;
  /** The recording stops by itself after this long. */
  readonly maxSeconds: number;
}

export interface FinishedRecording {
  readonly filePath: string;
  readonly durationMs: number;
  /** The recorder's own failure line when it exited with an error, such as a missing phone or Camera access. */
  readonly failure?: string;
}

/** Records a leased simulator or phone screen to a movie file, one recording per device. */
export interface IosRecorder {
  start(input: RecordingStart): Promise<void>;
  /** Finishes the device's recording, or returns the one maxSeconds already finished. `undefined` when there is none. */
  stop(udid: string): Promise<FinishedRecording | undefined>;
  /** Finishes every recording. */
  dispose(): Promise<void>;
}
