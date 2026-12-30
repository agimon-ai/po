import { createElement, Fragment, type ReactNode } from 'react';

/** A translated sentence with `{name}` slots filled by elements, such as a bold session name. */
export function richText(template: string, nodes: Readonly<Record<string, ReactNode>>): ReactNode {
  const parts = template.split(/(\{\w+\})/u).map((part) => {
    const name = /^\{(\w+)\}$/u.exec(part)?.[1];
    return name !== undefined && Object.hasOwn(nodes, name) ? nodes[name] : part;
  });
  return createElement(Fragment, null, ...parts);
}
