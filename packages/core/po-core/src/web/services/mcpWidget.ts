import type { PoMcpWidgetProps } from '../types/mcpWidget';

/** Types one package-owned MCP widget without coupling the route to the composed host. */
export function defineMcpWidget<T extends (props: PoMcpWidgetProps) => unknown>(widget: T): T {
  return widget;
}
