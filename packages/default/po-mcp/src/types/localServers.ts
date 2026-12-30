export interface LocalMcpServerResult {
  name: string;
  status: string;
  tools: string[];
}

/** Server-side capability for session-owned development stacks, never a model-visible management API. */
export interface PoMcpLocalServersService {
  attach(input: { name: string; url: string }, signal?: AbortSignal): Promise<LocalMcpServerResult>;
  detach(name: string): Promise<void>;
}
