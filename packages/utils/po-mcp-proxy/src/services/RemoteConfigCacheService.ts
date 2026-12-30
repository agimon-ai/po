/**
 * RemoteConfigCacheService
 *
 * DESIGN PATTERNS:
 * - Service pattern for cache management
 * - Single responsibility principle
 * - File-based caching with TTL support
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Handle file system errors gracefully
 * - Keep cache organized by URL hash
 * - Implement automatic cache expiration
 *
 * AVOID:
 * - Storing sensitive data in cache (headers with tokens)
 * - Unbounded cache growth
 * - Missing error handling for file operations
 */

import { type ProxyHostService, requireProxyHost } from '../host';
import type { RemoteMcpConfiguration } from '../types';
import type { LoggerLike } from './logger';

interface CacheEntry {
  data: RemoteMcpConfiguration;
  timestamp: number;
  expiresAt: number;
  url: string;
}

/**
 * Service for caching remote MCP configurations
 */
export class RemoteConfigCacheService {
  private cacheDir: string;
  private cacheTTL: number; // Time to live in milliseconds
  private readEnabled: boolean; // Whether to read from cache
  private writeEnabled: boolean; // Whether to write to cache
  private logger: LoggerLike;
  private readonly host?: ProxyHostService;

  constructor(
    options?: {
      ttl?: number;
      readEnabled?: boolean;
      writeEnabled?: boolean;
      host?: ProxyHostService;
    },
    logger: LoggerLike = console,
  ) {
    this.host = options?.host;
    const host = requireProxyHost(this.host);
    this.cacheDir = host.path.join(host.temporaryDirectory(), 'mcp-proxy-cache', 'remote-configs');
    this.cacheTTL = options?.ttl || 60 * 60 * 1000; // Default: 1 hour
    this.readEnabled = options?.readEnabled !== undefined ? options.readEnabled : true;
    this.writeEnabled = options?.writeEnabled !== undefined ? options.writeEnabled : true;
    this.logger = logger;
  }

  /**
   * Generate a hash key from remote config URL
   * Only uses URL for hashing to avoid caching credentials in the key
   */
  private async generateCacheKey(url: string): Promise<string> {
    // Generate SHA-256 hash of the URL
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(url));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  /**
   * Get the cache file path for a given cache key
   */
  private getCacheFilePath(cacheKey: string): string {
    return requireProxyHost(this.host).path.join(this.cacheDir, `${cacheKey}.json`);
  }

  /**
   * Initialize cache directory
   * Uses mkdir with recursive option which handles existing directories gracefully
   * (no check-then-create race)
   */
  private async ensureCacheDir(): Promise<void> {
    try {
      await requireProxyHost(this.host).fs.mkdir(this.cacheDir, { recursive: true });
    } catch (error: unknown) {
      if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) {
        throw error;
      }
    }
  }

  /**
   * Get cached data for a remote config URL
   */
  async get(url: string): Promise<RemoteMcpConfiguration | null> {
    if (!this.readEnabled) {
      return null;
    }

    try {
      await this.ensureCacheDir();

      const cacheKey = await this.generateCacheKey(url);
      const cacheFilePath = this.getCacheFilePath(cacheKey);

      const cacheContent = await requireProxyHost(this.host).fs.readFile(cacheFilePath, 'utf-8');
      const cacheEntry: CacheEntry = JSON.parse(cacheContent);

      // Check if cache has expired
      const now = Date.now();
      if (now > cacheEntry.expiresAt) {
        // Cache expired, delete it
        await requireProxyHost(this.host)
          .fs.unlink(cacheFilePath)
          .catch((error: unknown) => {
            if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return;
            this.logger.warn('Failed to remove expired remote config cache entry');
          });
        return null;
      }

      const expiresInSeconds = Math.round((cacheEntry.expiresAt - now) / 1000);
      this.logger.debug(`Remote config cache hit for ${url} (expires in ${expiresInSeconds}s)`);
      return cacheEntry.data;
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return null;
      this.logger.warn(`Failed to read remote config cache for ${url}`, error);
      return null;
    }
  }

  /**
   * Set cached data for a remote config URL
   */
  async set(url: string, data: RemoteMcpConfiguration): Promise<void> {
    if (!this.writeEnabled) {
      return;
    }

    try {
      await this.ensureCacheDir();

      const cacheKey = await this.generateCacheKey(url);
      const cacheFilePath = this.getCacheFilePath(cacheKey);

      const now = Date.now();
      const cacheEntry: CacheEntry = {
        data,
        timestamp: now,
        expiresAt: now + this.cacheTTL,
        url, // Store URL for debugging/transparency
      };

      await requireProxyHost(this.host).fs.writeFile(cacheFilePath, JSON.stringify(cacheEntry, null, 2), 'utf-8');
      this.logger.debug(`Cached remote config for ${url} (TTL: ${Math.round(this.cacheTTL / 1000)}s)`);
    } catch (error) {
      this.logger.warn(`Failed to write remote config cache for ${url}`, error);
    }
  }

  /**
   * Clear cache for a specific URL
   */
  async clear(url: string): Promise<void> {
    try {
      const cacheKey = await this.generateCacheKey(url);
      const cacheFilePath = this.getCacheFilePath(cacheKey);

      await requireProxyHost(this.host).fs.unlink(cacheFilePath);
      this.logger.debug(`Cleared remote config cache for ${url}`);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return;
      this.logger.warn(`Failed to clear remote config cache for ${url}`, error);
    }
  }

  /**
   * Clear all cached remote configs
   */
  async clearAll(): Promise<void> {
    try {
      const host = requireProxyHost(this.host);
      const files = await host.fs.readdir(this.cacheDir);
      const deletePromises = files
        .filter((file) => file.endsWith('.json'))
        .map((file) =>
          host.fs.unlink(host.path.join(this.cacheDir, file)).catch((error) => {
            this.logger.debug(`Failed to delete remote config cache file ${file}`, error);
          }),
        );

      await Promise.all(deletePromises);
      this.logger.debug(`Cleared all remote config cache entries (${files.length} files)`);
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return;
      this.logger.warn('Failed to clear all remote config cache', error);
    }
  }

  /**
   * Clean up expired cache entries
   */
  async cleanExpired(): Promise<void> {
    try {
      const now = Date.now();
      const host = requireProxyHost(this.host);
      const files = await host.fs.readdir(this.cacheDir);
      const jsonFiles = files.filter((file) => file.endsWith('.json'));

      // Process all cache files in parallel
      const results = await Promise.all(
        jsonFiles.map(async (file) => {
          const filePath = host.path.join(this.cacheDir, file);
          try {
            const content = await host.fs.readFile(filePath, 'utf-8');
            const entry: CacheEntry = JSON.parse(content);

            if (now > entry.expiresAt) {
              await host.fs.unlink(filePath);
              return true; // expired and deleted
            }
            return false; // not expired
          } catch (error) {
            // If we can't read or parse the file, delete it
            await host.fs.unlink(filePath).catch(() => {
              this.logger.debug(`Failed to delete corrupt cache file ${filePath}`, error);
            });
            this.logger.warn(`Removed unreadable remote config cache file ${filePath}`, error);
            return true; // treated as expired
          }
        }),
      );

      const expiredCount = results.filter(Boolean).length;

      if (expiredCount > 0) {
        this.logger.debug(`Cleaned up ${expiredCount} expired remote config cache entries`);
      }
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return;
      this.logger.warn('Failed to clean expired remote config cache', error);
    }
  }

  /**
   * Get cache statistics
   */
  async getStats(): Promise<{ totalEntries: number; totalSize: number }> {
    try {
      const host = requireProxyHost(this.host);
      const files = await host.fs.readdir(this.cacheDir);
      const jsonFiles = files.filter((file) => file.endsWith('.json'));

      // Read all files in parallel and calculate sizes
      const sizes = await Promise.all(
        jsonFiles.map(async (file) => {
          const filePath = host.path.join(this.cacheDir, file);
          try {
            return (await host.fs.readFile(filePath)).byteLength;
          } catch {
            // Ignore errors for individual files
            return 0;
          }
        }),
      );

      const totalSize = sizes.reduce((sum, size) => sum + size, 0);

      return {
        totalEntries: jsonFiles.length,
        totalSize,
      };
    } catch (error) {
      if ((error as { code?: string }).code === 'ENOENT') return { totalEntries: 0, totalSize: 0 };
      this.logger.warn('Failed to get remote config cache stats', error);
      return { totalEntries: 0, totalSize: 0 };
    }
  }

  /**
   * Check if read from cache is enabled
   */
  isReadEnabled(): boolean {
    return this.readEnabled;
  }

  /**
   * Check if write to cache is enabled
   */
  isWriteEnabled(): boolean {
    return this.writeEnabled;
  }

  /**
   * Set read enabled state
   */
  setReadEnabled(enabled: boolean): void {
    this.readEnabled = enabled;
  }

  /**
   * Set write enabled state
   */
  setWriteEnabled(enabled: boolean): void {
    this.writeEnabled = enabled;
  }
}
