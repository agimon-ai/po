import { PO_MCP_SESSION_ENV_VAR } from '@agimon-ai/po-core/mcpSession';
import { describe, expect, it } from 'vitest';

import { readSessionConfig, sessionConfigEnvironment } from '../src/exports';
import { readSessionConfig as readServiceSessionConfig } from '../src/services/sessionConfig';

const DEFAULT_REPO_ROOT = '/admitted/repo';
const DEFAULT_STAGING = '/admitted/staging';

function envWith(value: unknown): Record<string, string | undefined> {
  return { [PO_MCP_SESSION_ENV_VAR]: typeof value === 'string' ? value : JSON.stringify(value) };
}

describe('readSessionConfig', () => {
  it('re-exports the injected session config reader directly from the package entrypoint', () => {
    expect(readSessionConfig).toBe(readServiceSessionConfig);
  });

  it('uses only the admitted environment and explicit fallback directories', () => {
    expect(readSessionConfig({}, DEFAULT_REPO_ROOT, DEFAULT_STAGING)).toEqual({
      repoRoot: DEFAULT_REPO_ROOT,
      stagingDirectory: DEFAULT_STAGING,
    });
  });

  it('reads the configuration po resolved for this session', () => {
    const config = readSessionConfig(
      envWith({
        repoRoot: '/repo',
        generatedConfigPath: '/run/staging/mcp.json',
        pluginConfigPaths: ['/repo/plugins/design/.mcp.json'],
        allowlist: { servers: ['pencil'], proxy: ['log-sink'] },
        stagingDirectory: '/run/staging',
      }),
      DEFAULT_REPO_ROOT,
      DEFAULT_STAGING,
    );

    expect(config).toEqual({
      repoRoot: '/repo',
      generatedConfigPath: '/run/staging/mcp.json',
      pluginConfigPaths: ['/repo/plugins/design/.mcp.json'],
      allowlist: { servers: ['pencil'], proxy: ['log-sink'] },
      stagingDirectory: '/run/staging',
    });
  });

  // A bare Pi session outside po still gets the repository's own servers.
  it('falls back to the injected defaults when nothing was supplied', () => {
    const config = readSessionConfig({}, DEFAULT_REPO_ROOT, DEFAULT_STAGING);

    expect(config.repoRoot).toBe(DEFAULT_REPO_ROOT);
    expect(config.pluginConfigPaths).toBeUndefined();
    expect(config.allowlist).toBeUndefined();
    expect(config.stagingDirectory).toBe(DEFAULT_STAGING);
  });

  // Losing MCP is recoverable; losing the session is not.
  it('falls back rather than throwing on a malformed value', () => {
    expect(readSessionConfig(envWith('{ not json'), DEFAULT_REPO_ROOT, DEFAULT_STAGING).repoRoot).toBe(
      DEFAULT_REPO_ROOT,
    );
  });

  it('falls back when the value is not an object', () => {
    expect(readSessionConfig(envWith('"a string"'), DEFAULT_REPO_ROOT, DEFAULT_STAGING).repoRoot).toBe(
      DEFAULT_REPO_ROOT,
    );
    expect(readSessionConfig(envWith('null'), DEFAULT_REPO_ROOT, DEFAULT_STAGING).repoRoot).toBe(DEFAULT_REPO_ROOT);
  });

  it('ignores fields of the wrong type', () => {
    const config = readSessionConfig(
      envWith({ repoRoot: 42, pluginConfigPaths: 'not-a-list', stagingDirectory: '' }),
      DEFAULT_REPO_ROOT,
      DEFAULT_STAGING,
    );

    expect(config.repoRoot).toBe(DEFAULT_REPO_ROOT);
    expect(config.pluginConfigPaths).toBeUndefined();
    expect(config.stagingDirectory).toBe(DEFAULT_STAGING);
  });

  it('drops non-string entries from the plugin list', () => {
    const config = readSessionConfig(
      envWith({ repoRoot: '/repo', pluginConfigPaths: ['/a/.mcp.json', 7, ''] }),
      DEFAULT_REPO_ROOT,
      DEFAULT_STAGING,
    );

    expect(config.pluginConfigPaths).toEqual(['/a/.mcp.json']);
  });

  describe('allowlist', () => {
    it('keeps a server list on its own', () => {
      const config = readSessionConfig(
        envWith({ repoRoot: '/repo', allowlist: { servers: ['pencil'] } }),
        DEFAULT_REPO_ROOT,
        DEFAULT_STAGING,
      );

      expect(config.allowlist).toEqual({ servers: ['pencil'] });
    });

    it('keeps a proxy list on its own', () => {
      const config = readSessionConfig(
        envWith({ repoRoot: '/repo', allowlist: { proxy: ['log-sink'] } }),
        DEFAULT_REPO_ROOT,
        DEFAULT_STAGING,
      );

      expect(config.allowlist).toEqual({ proxy: ['log-sink'] });
    });

    // An empty allowlist means the same as none: keep everything.
    it('reports no allowlist when both lists are empty', () => {
      const config = readSessionConfig(
        envWith({ repoRoot: '/repo', allowlist: { servers: [], proxy: [] } }),
        DEFAULT_REPO_ROOT,
        DEFAULT_STAGING,
      );

      expect(config.allowlist).toBeUndefined();
    });

    it('reports no allowlist when the field is not an object', () => {
      expect(
        readSessionConfig(envWith({ repoRoot: '/repo', allowlist: 'all' }), DEFAULT_REPO_ROOT, DEFAULT_STAGING)
          .allowlist,
      ).toBeUndefined();
      expect(
        readSessionConfig(envWith({ repoRoot: '/repo', allowlist: null }), DEFAULT_REPO_ROOT, DEFAULT_STAGING)
          .allowlist,
      ).toBeUndefined();
    });
  });
});

describe('sessionConfigEnvironment', () => {
  it('round-trips through the environment po hands the child process', () => {
    const config = { repoRoot: '/repo', stagingDirectory: '/run/staging', allowlist: { servers: ['pencil'] } };

    expect(readSessionConfig(sessionConfigEnvironment(config), DEFAULT_REPO_ROOT, DEFAULT_STAGING)).toEqual(config);
  });
});
