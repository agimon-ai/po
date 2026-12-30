import { raw } from 'hono/html';
import type { Child } from 'hono/jsx';

import type { DashboardLocale } from '../locale.js';
import { globalStyles } from './styles.js';

/**
 * Layout component props
 */
interface LayoutProps {
  title: string;
  children: Child;
  locale: DashboardLocale;
}

/**
 * Layout component
 *
 * Provides the HTML wrapper with styles and meta tags for SSR
 */
export function Layout({ title, children, locale }: LayoutProps) {
  return (
    <html lang={locale}>
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>{title}</title>
        <style>{raw(globalStyles)}</style>
      </head>
      <body>{children}</body>
    </html>
  );
}
