/**
 * Utility formatters for dashboard display
 */

/**
 * Format a Date object to a human-readable string
 *
 * @param date - Date to format
 * @returns Formatted timestamp string
 */
export function formatTimestamp(date: Date, locale: string = 'en'): string {
  return date.toLocaleString(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/**
 * Truncate a message to a maximum length with ellipsis
 *
 * @param text - Text to truncate
 * @param maxLength - Maximum length before truncation
 * @returns Truncated text with ellipsis if needed
 */
export function truncateMessage(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength - 3)}...`;
}

/**
 * Get the color hex code for a log level
 *
 * @param level - Log level (trace, debug, info, warn, error, fatal)
 * @returns Hex color code
 */
export function getLevelColor(level: string): string {
  const colors: Record<string, string> = {
    trace: '#9e9e9e',
    debug: '#2196f3',
    info: '#4caf50',
    warn: '#ff9800',
    error: '#f44336',
    fatal: '#d32f2f',
  };

  return colors[level.toLowerCase()] || '#333';
}
