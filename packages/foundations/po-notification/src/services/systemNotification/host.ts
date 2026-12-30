export const notificationPlatform = (): string => (typeof process === 'undefined' ? '' : process.platform);
