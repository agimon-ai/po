/**
 * Constants barrel export.
 *
 * DESIGN PATTERNS:
 * - Barrel export pattern for clean public API
 * - Runtime constants separated from type definitions
 *
 * AVOID:
 * - Exporting types from this module (use ../types/ instead)
 */

export { DEFAULT_TOOL_TIMEOUT_MS } from './timeouts.js';
