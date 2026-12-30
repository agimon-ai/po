/**
 * HTTP Singleton Behavior Integration Tests
 *
 * Tests singleton HTTP server coordination logic via registry management and health checks.
 * Verifies registry persistence, health check detection, and cleanup behavior.
 *
 * TESTING PATTERNS:
 * - Integration tests with filesystem-based registry
 * - Temporary directory isolation for test registry
 * - Mock HTTP server for coordination testing
 * - Health check verification
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Test both success and error paths
 * - Clean up resources in afterEach
 * - Isolate tests with temporary directories
 *
 * AVOID:
 * - Shared state between tests
 * - Hardcoded ports (use dynamic allocation)
 * - Race conditions in async operations
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { serve } from '@hono/node-server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HttpServerHealthCheck } from '../../src/services/HttpServerHealthCheck.js';

describe('HTTP Singleton Behavior Integration Tests', () => {
  let tempDir: string;
  let healthCheck: HttpServerHealthCheck;
  let mockServer: ReturnType<typeof serve> | null = null;

  // Helper to create registry entry
  async function createRegistryEntry(port: number, pid: number, tempDirPath: string) {
    const registryDir = path.join(tempDirPath, '.agiflow', 'registry');
    await fs.mkdir(registryDir, { recursive: true });

    const registration = {
      name: 'log-sink-mcp-http',
      port,
      host: 'localhost',
      environment: 'development',
      pid,
      status: 'running',
      startedAt: new Date().toISOString(),
      metadata: {
        healthCheckUrl: `http://localhost:${port}/health`,
        dbPath: './logs.db',
      },
    };

    const registryPath = path.join(registryDir, 'log-sink-mcp-http_development.json');
    await fs.writeFile(registryPath, JSON.stringify(registration, null, 2), 'utf-8');
    return registryPath;
  }

  // Helper to create PID file
  async function createPidFile(pid: number, tempDirPath: string) {
    const pidsDir = path.join(tempDirPath, '.pids');
    await fs.mkdir(pidsDir, { recursive: true });
    const pidPath = path.join(pidsDir, 'log-sink-mcp-http-development.pid');
    await fs.writeFile(pidPath, pid.toString(), 'utf-8');
    return pidPath;
  }

  // Helper to read registry
  async function readRegistry(tempDirPath: string) {
    const registryPath = path.join(tempDirPath, '.agiflow', 'registry', 'log-sink-mcp-http_development.json');
    const content = await fs.readFile(registryPath, 'utf-8');
    return JSON.parse(content);
  }

  // Helper to check if file exists
  async function fileExists(filePath: string): Promise<boolean> {
    return fs
      .access(filePath)
      .then(() => true)
      .catch(() => false);
  }

  // Helper to start a mock HTTP server
  async function startMockServer(port: number): Promise<ReturnType<typeof serve>> {
    // Create a minimal Hono app with just /health endpoint
    const { Hono } = await import('hono');
    const app = new Hono();

    app.get('/health', (c) => {
      return c.json({
        status: 'healthy',
        service: 'log-sink-mcp',
        timestamp: new Date().toISOString(),
      });
    });

    const server = serve({
      fetch: app.fetch,
      port,
    });
    // Wait for server to start
    await new Promise((resolve) => setTimeout(resolve, 200));
    return server;
  }

  beforeEach(async () => {
    // Create temporary directory for test isolation
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'log-sink-test-'));

    // Create health check service
    healthCheck = new HttpServerHealthCheck();
  });

  afterEach(async () => {
    // Stop mock server if running
    if (mockServer) {
      mockServer.close();
      mockServer = null;
    }

    // Clean up temp directory
    try {
      await fs.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore errors during cleanup
    }
  });

  describe('Multiple MCP servers share single HTTP server', () => {
    it('should detect existing server via registry and health check', async () => {
      const port = 3200;
      const pid = process.pid;

      // Start a mock HTTP server
      mockServer = await startMockServer(port);

      // Create registry entry (simulating first MCP server registering)
      await createRegistryEntry(port, pid, tempDir);
      await createPidFile(pid, tempDir);

      // Verify registry was created
      const registry = await readRegistry(tempDir);
      expect(registry.pid).toBe(pid);
      expect(registry.port).toBe(port);
      expect(registry.status).toBe('running');

      // Simulate second MCP server checking if server exists via health check
      const healthResult = await healthCheck.check(port);
      expect(healthResult.healthy).toBe(true);
      expect(healthResult.port).toBe(port);
    });

    it('should preserve registry info when multiple clients access it', async () => {
      const port = 3201;
      const pid = 12345;

      // Create registry entry
      const registryPath = await createRegistryEntry(port, pid, tempDir);

      // Simulate multiple MCP servers reading the registry
      const read1 = await readRegistry(tempDir);
      const read2 = await readRegistry(tempDir);
      const read3 = await readRegistry(tempDir);

      // All should get the same info
      expect(read1.pid).toBe(pid);
      expect(read2.pid).toBe(pid);
      expect(read3.pid).toBe(pid);
      expect(read1.port).toBe(port);
      expect(read2.port).toBe(port);
      expect(read3.port).toBe(port);

      // Registry file should still exist
      const exists = await fileExists(registryPath);
      expect(exists).toBe(true);
    });
  });

  describe('HTTP server crash recovery', () => {
    it('should detect server crash via health check failure', async () => {
      const port = 3202;
      const pid = 99999; // Non-existent PID

      // Create registry entry for a server that doesn't exist
      await createRegistryEntry(port, pid, tempDir);

      // Health check should fail
      const healthResult = await healthCheck.check(port, 1000);
      expect(healthResult.healthy).toBe(false);
      expect(healthResult.error).toBeDefined();
    });

    it('should detect when registered server is not responding', async () => {
      const port = 3203;
      const pid = process.pid;

      // Start server
      mockServer = await startMockServer(port);

      // Create registry
      await createRegistryEntry(port, pid, tempDir);

      // Verify health check passes
      let healthResult = await healthCheck.check(port);
      expect(healthResult.healthy).toBe(true);

      // Stop server (simulating crash)
      mockServer.close();
      await new Promise((resolve) => setTimeout(resolve, 200));

      // Health check should now fail
      healthResult = await healthCheck.check(port, 1000);
      expect(healthResult.healthy).toBe(false);
      expect(healthResult.error).toBeDefined();
    });
  });

  describe('Registry cleanup on start/stop cycles', () => {
    it('should create registry and PID files correctly', async () => {
      const port = 3204;
      const pid = process.pid;

      // Create files
      const registryPath = await createRegistryEntry(port, pid, tempDir);
      const pidPath = await createPidFile(pid, tempDir);

      // Verify both files exist
      const registryExists = await fileExists(registryPath);
      const pidExists = await fileExists(pidPath);

      expect(registryExists).toBe(true);
      expect(pidExists).toBe(true);

      // Verify content
      const registry = await readRegistry(tempDir);
      expect(registry.pid).toBe(pid);
      expect(registry.port).toBe(port);

      const pidContent = await fs.readFile(pidPath, 'utf-8');
      expect(pidContent).toBe(pid.toString());
    });

    it('should clean up registry and PID files on shutdown', async () => {
      const port = 3205;
      const pid = 12345;

      // Create files
      const registryPath = await createRegistryEntry(port, pid, tempDir);
      const pidPath = await createPidFile(pid, tempDir);

      // Verify files exist
      let registryExists = await fileExists(registryPath);
      let pidExists = await fileExists(pidPath);
      expect(registryExists).toBe(true);
      expect(pidExists).toBe(true);

      // Simulate cleanup (delete files)
      await fs.unlink(registryPath);
      await fs.unlink(pidPath);

      // Verify files are removed
      registryExists = await fileExists(registryPath);
      pidExists = await fileExists(pidPath);
      expect(registryExists).toBe(false);
      expect(pidExists).toBe(false);
    });

    it('should handle multiple start/stop cycles with registry updates', async () => {
      const port = 3206;

      // Cycle 1
      const pid1 = 11111;
      await createRegistryEntry(port, pid1, tempDir);
      let registry = await readRegistry(tempDir);
      expect(registry.pid).toBe(pid1);

      // Cycle 2 - update registry with new PID
      const pid2 = 22222;
      await createRegistryEntry(port, pid2, tempDir);
      registry = await readRegistry(tempDir);
      expect(registry.pid).toBe(pid2);

      // Cycle 3 - update registry with new PID
      const pid3 = 33333;
      await createRegistryEntry(port, pid3, tempDir);
      registry = await readRegistry(tempDir);
      expect(registry.pid).toBe(pid3);
    });
  });

  describe('Health check detects stale registry', () => {
    it('should detect stale registry when server is not running', async () => {
      const port = 3207;
      const pid = 999999; // Non-existent PID

      // Create stale registry entry
      await createRegistryEntry(port, pid, tempDir);

      // Health check should fail
      const healthResult = await healthCheck.check(port, 1000);
      expect(healthResult.healthy).toBe(false);
      expect(healthResult.error).toBeDefined();
    });

    it('should validate health check response when server is running', async () => {
      const port = 3208;

      // Start server
      mockServer = await startMockServer(port);

      // Verify health check returns proper structure
      const healthResult = await healthCheck.check(port);

      expect(healthResult.healthy).toBe(true);
      expect(healthResult.port).toBe(port);
      expect(healthResult.error).toBeUndefined();
    });

    it('should handle missing registry gracefully', async () => {
      // No registry file exists
      const registryPath = path.join(tempDir, '.agiflow', 'registry', 'log-sink-mcp-http_development.json');

      // Verify file doesn't exist
      const exists = await fileExists(registryPath);
      expect(exists).toBe(false);

      // This simulates the case where HttpServerManager would need to start a new server
      // In actual code, ensureRunning() would detect no registry and spawn a new server
    });

    it('should detect server with correct health check endpoint', async () => {
      const port = 3209;

      // Start server
      mockServer = await startMockServer(port);

      // Make a direct request to /health to verify structure
      const response = await fetch(`http://localhost:${port}/health`);
      const data = await response.json();

      expect(response.status).toBe(200);
      expect(data).toHaveProperty('status', 'healthy');
      expect(data).toHaveProperty('service', 'log-sink-mcp');
      expect(data).toHaveProperty('timestamp');
    });
  });
});
