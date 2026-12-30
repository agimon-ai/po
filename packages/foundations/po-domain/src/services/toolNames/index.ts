/**
 * Translation from Claude tool names to Pi tool names.
 *
 * Agent definitions inside a domain's plugins are authored with Claude names and
 * have to be rewritten before Pi loads them. Pi and Po name their tools in lower
 * snake case (`read`, `exec`, `load_skill`) while Claude uses PascalCase, so a
 * name already written for Pi or Po passes through without a second table.
 */

const CLAUDE_TO_PI = new Map([
  ['Read', 'read'],
  ['Edit', 'edit'],
  ['Write', 'write'],
  ['Bash', 'bash'],
  ['Glob', 'find'],
  ['Grep', 'grep'],
  ['Agent', 'subagent'],
]);

const PO_TOOL_NAME = /^[a-z][a-z0-9_]*$/;
const MCP_TOOL = 'mcp';
const SKILL_TOOL = 'Skill';
const MCP_TOOL_PREFIX = 'mcp__';
const WEB_TOOLS = new Set(['WebFetch', 'WebSearch']);

/**
 * Pi's name for a tool named in an agent definition.
 *
 * Returns undefined for Skill, which Pi discovers rather than declares. Web and
 * MCP tools all collapse onto Pi's single `mcp` tool. Pi and Po names such as
 * `exec` pass through unchanged, and an unrecognised Claude name throws rather
 * than reaching Pi as a tool it will silently ignore.
 */
export function toPiToolName(tool: string): string | undefined {
  if (tool === SKILL_TOOL) return undefined;
  if (WEB_TOOLS.has(tool) || tool.startsWith(MCP_TOOL_PREFIX)) return MCP_TOOL;
  const mapped = CLAUDE_TO_PI.get(tool);
  if (mapped) return mapped;
  if (PO_TOOL_NAME.test(tool)) return tool;
  throw new Error(`Unsupported agent tool: ${tool}`);
}
