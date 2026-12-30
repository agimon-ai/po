export interface NativeRunCompletion {
  runId: string;
  status: 'completed' | 'failed' | 'stopped';
  output: string;
  error?: string;
}

export interface NativeRunWaiter {
  result: Promise<NativeRunCompletion>;
  dispose(): void;
}
