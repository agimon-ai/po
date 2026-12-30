/**
 * HttpServerHealthCheck
 *
 * Service for checking HTTP server health status using native fetch.
 * Pings /health endpoint to determine if server is running.
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 * - Dependency injection via Effect composition root
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 * - Return typed results
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 * - Synchronous blocking operations
 * - Missing error handling
 */

/**
 * Health check result
 */
import { FetchHttpClient } from 'effect/http';

export interface HealthCheckResult {
  /**
   * Whether the server is healthy and responding
   */
  healthy: boolean;

  /**
   * Port number if server is healthy
   */
  port?: number;

  /**
   * Service name from health response (e.g., "po-logsink")
   */
  serviceName?: string;

  /**
   * Running server package version when reported by the health endpoint.
   */
  dbPathHash?: string;
  version?: string;

  /**
   * Error message if health check failed
   */
  error?: string;
}

/**
 * HTTP Server Health Check Service
 *
 * Checks if HTTP server is running and healthy by pinging the /health endpoint
 */
export class HttpServerHealthCheck {
  private readonly defaultTimeout = 5000; // 5 seconds

  /**
   * Check if HTTP server is running and healthy
   *
   * @param port - Port number to check
   * @param timeout - Timeout in milliseconds (default: 5000)
   * @returns Health check result
   */
  async check(port: number, timeout: number = this.defaultTimeout): Promise<HealthCheckResult> {
    try {
      const url = `http://127.0.0.1:${port}/health`;

      // Use AbortController for timeout
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);

      try {
        const fetchImpl = FetchHttpClient.Fetch.defaultValue();
        const response = await fetchImpl(url, {
          redirect: 'error',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
          },
        });

        // Check if response is OK (status 200-299)
        if (!response.ok) {
          return {
            healthy: false,
            error: `HTTP error ${response.status}: ${response.statusText}`,
          };
        }

        // Parse response body
        const data = (await response.json()) as {
          status?: string;
          service?: string;
          serviceName?: string;
          dbPathHash?: string;
          version?: string;
        };

        // Verify response structure
        if (data.status === 'healthy') {
          return {
            healthy: true,
            port,
            dbPathHash: data.dbPathHash,
            serviceName: data.serviceName ?? data.service,
            ...(data.version ? { version: data.version } : {}),
          };
        }

        return {
          healthy: false,
          error: `Unexpected health status: ${data.status || 'unknown'}`,
        };
      } catch (fetchError) {
        // Handle different error types
        if (fetchError instanceof Error) {
          // AbortError means timeout
          if (fetchError.name === 'AbortError') {
            return {
              healthy: false,
              error: `Health check timed out after ${timeout}ms`,
            };
          }

          // ECONNREFUSED or other network errors
          if ('code' in fetchError && fetchError.code === 'ECONNREFUSED') {
            return {
              healthy: false,
              error: 'Connection refused - server not running',
            };
          }

          return {
            healthy: false,
            error: `Network error: ${fetchError.message}`,
          };
        }

        return {
          healthy: false,
          error: `Unknown error: ${String(fetchError)}`,
        };
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (error) {
      // Catch-all for unexpected errors
      return {
        healthy: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
