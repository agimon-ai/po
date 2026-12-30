import { Fragment, type ReactNode } from 'react';

/**
 * A translated sentence with styled parts: each `{name}` placeholder becomes its slot's node, so a
 * language can move the bold name anywhere in the sentence. Unknown placeholders stay as written.
 */
export function richText(template: string, slots: Readonly<Record<string, ReactNode>>): ReactNode[] {
  return template.split(/(\{\w+\})/u).map((part, index) => {
    const name = /^\{(\w+)\}$/u.exec(part)?.[1];
    return name !== undefined && Object.hasOwn(slots, name) ? <Fragment key={index}>{slots[name]}</Fragment> : part;
  });
}
