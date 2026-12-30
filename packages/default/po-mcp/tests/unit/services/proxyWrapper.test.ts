import { describe, expect, it } from 'vitest';

import * as configSources from '../../../src/services/configSources';
import { isProxyWrapper, PROXY_SERVER_NAME } from '../../../src/services/proxyWrapper';

describe('proxyWrapper', () => {
  it.each([PROXY_SERVER_NAME, 'agiflow-proxy'])('reserves %s for the MCP proxy', (name) => {
    expect(isProxyWrapper(name)).toBe(true);
  });

  it.each(['github', 'Mcp-Proxy', 'mcp-proxy2', ''])('leaves %j to the person', (name) => {
    expect(isProxyWrapper(name)).toBe(false);
  });

  it('is the one definition configSources still re-exports', () => {
    expect(configSources.isProxyWrapper).toBe(isProxyWrapper);
    expect(configSources.PROXY_SERVER_NAME).toBe(PROXY_SERVER_NAME);
  });
});
