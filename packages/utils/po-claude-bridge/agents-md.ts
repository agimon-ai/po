// AGENTS.md discovery and fingerprint sanitization for forwarding to Claude Code.
// Adapted from the OMP bridge to use Pi paths and identifiers.

import type { AgentsMdHost } from './host.js';

export function resolveAgentsMdPath(host: AgentsMdHost): string | undefined {
  const fromCwd = findAgentsMdInParents(host.cwd(), host);
  if (fromCwd) return fromCwd;
  const globalAgentsPath = host.path.join(host.homeDir(), '.pi', 'agent', 'AGENTS.md');
  if (host.fs.existsSync(globalAgentsPath)) return globalAgentsPath;
  return undefined;
}

export function findAgentsMdInParents(startDir: string, host: Pick<AgentsMdHost, 'fs' | 'path'>): string | undefined {
  let current = host.path.resolve(startDir);
  while (true) {
    const candidate = host.path.join(current, 'AGENTS.md');
    if (host.fs.existsSync(candidate)) return candidate;
    const parent = host.path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export function extractAgentsAppend(host: AgentsMdHost): string | undefined {
  const agentsPath = resolveAgentsMdPath(host);
  if (!agentsPath) return undefined;
  try {
    const content = host.fs.readFileSync(agentsPath, 'utf-8').trim();
    if (!content) return undefined;
    const sanitized = sanitizeAgentsContent(content);
    return sanitized.length > 0 ? `# CLAUDE.md\n\n${sanitized}` : undefined;
  } catch {
    return undefined;
  }
}

export function sanitizeAgentsContent(content: string): string {
  // Preserve the OMP bridge's fingerprint mitigation for Pi. Rewrite the config
  // directory first so the bare-word replacement cannot produce `.environment`.
  return content.replace(/\.pi\b/gi, '.claude').replace(/\bpi\b/gi, 'environment');
}
