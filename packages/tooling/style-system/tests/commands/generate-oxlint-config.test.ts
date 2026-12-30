/**
 * GenerateOxlintConfig Command Tests
 *
 * TESTING PATTERNS:
 * - Test command metadata (name, description)
 * - Test option parsing and defaults
 * - Verify option definitions without executing the action handler
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Test both success and error paths
 * - Verify exit codes for error cases
 *
 * AVOID:
 * - Testing implementation details
 * - Not mocking external dependencies
 * - Missing error case tests
 */

import { describe, expect, it } from 'vitest';
import { generateOxlintConfigCommand } from '../../src/commands/generate-oxlint-config';

describe('GenerateOxlintConfigCommand', () => {
  it('should have correct command name', () => {
    expect(generateOxlintConfigCommand.name()).toBe('generate-oxlint-config');
  });

  it('should have correct description', () => {
    expect(generateOxlintConfigCommand.description()).toBe(
      'Generate oxlint no-restricted-classes config from theme CSS design tokens',
    );
  });

  it('should define three options', () => {
    const options = generateOxlintConfigCommand.options;
    expect(options).toHaveLength(3);
  });

  it('should define --app-path option', () => {
    const option = generateOxlintConfigCommand.options.find((o) => o.long === '--app-path');
    expect(option).toBeDefined();
    expect(option?.flags).toContain('-a');
  });

  it('should define --theme-path option', () => {
    const option = generateOxlintConfigCommand.options.find((o) => o.long === '--theme-path');
    expect(option).toBeDefined();
    expect(option?.flags).toContain('-t');
  });

  it('should define --output option', () => {
    const option = generateOxlintConfigCommand.options.find((o) => o.long === '--output');
    expect(option).toBeDefined();
    expect(option?.flags).toContain('-o');
  });
});
