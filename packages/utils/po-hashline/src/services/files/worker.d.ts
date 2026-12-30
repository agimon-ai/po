declare module 'virtual:po-worker-path' {
  export const path: import('./portable').FilePaths;
}

declare module 'virtual:po-worker-sha256' {
  export function sha256(bytes: Uint8Array): string;
}
