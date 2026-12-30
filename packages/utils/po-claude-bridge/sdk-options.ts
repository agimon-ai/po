import type { Options, Settings, SettingSource } from '@anthropic-ai/claude-agent-sdk';

import type { Config } from './config.js';

export function childOptions(
  baseEnv: Record<string, string | undefined>,
  provider: NonNullable<Config['provider']>,
  askClaude: boolean,
  retention?: 'short' | 'long' | 'none',
) {
  const managed = !askClaude && provider.appendSystemPrompt !== false;
  const settingSources: SettingSource[] = provider.settingSources ?? (managed ? [] : ['user', 'project']);
  const env: Record<string, string | undefined> = {
    ...baseEnv,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ENABLE_CLAUDEAI_MCP_SERVERS: '0',
    DISABLE_AUTO_COMPACT: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    ENABLE_TOOL_SEARCH: 'false',
  };
  const inherited = baseEnv.CLAUDE_CODE_PROMPT_CACHE_TTL;
  const ttl =
    retention === 'none'
      ? 'none'
      : retention === 'short'
        ? '5m'
        : retention === 'long'
          ? '1h'
          : (provider.promptCacheTtl ?? (inherited === '1h' ? '1h' : '5m'));
  for (const key of [
    'CLAUDE_CODE_PROMPT_CACHE_TTL',
    'FORCE_PROMPT_CACHING_5M',
    'CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL',
    'ENABLE_PROMPT_CACHING_1H',
    'DISABLE_PROMPT_CACHING',
    'DISABLE_PROMPT_CACHING_HAIKU',
    'DISABLE_PROMPT_CACHING_SONNET',
    'DISABLE_PROMPT_CACHING_OPUS',
    'DISABLE_PROMPT_CACHING_FABLE',
    'DISABLE_PROMPT_CACHING_MYTHOS',
  ])
    delete env[key];
  if (ttl === 'none') env.DISABLE_PROMPT_CACHING = '1';
  const settings = {
    autoDreamEnabled: false,
    precomputeCompactionEnabled: false,
    idleCompaction: false,
    syncClaudeAiSkills: false,
    syncClaudeAiPlugins: false,
    ...(ttl !== 'auto' && ttl !== 'none' ? { promptCacheTtl: ttl } : {}),
  } satisfies Settings;
  const child = {
    env,
    settings,
    settingSources,
    ...(managed && !settingSources.length ? { skills: [], verbatimPrompts: true } : {}),
  } satisfies Options;
  const seconds = (value?: string) => (value === '1h' ? 3600 : value === '5m' ? 300 : 0);
  return {
    child,
    ttl,
    diagnostics: {
      requestedTtlSeconds: seconds(ttl),
      environmentTtlSeconds: seconds(inherited),
      cacheDisabled: ttl === 'none',
    },
  };
}
