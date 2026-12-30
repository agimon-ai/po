import { dashboardLogger } from '../../lib/dashboardLogger';

const LAST_REPOSITORY_KEY = 'po.settings.repository';

/** The workspace Settings showed last, so a page opened without one lands on it again. */
export function rememberedRepository(): string {
  try {
    return localStorage.getItem(LAST_REPOSITORY_KEY) ?? '';
  } catch {
    return '';
  }
}

export function rememberRepository(repositoryId: string): void {
  try {
    localStorage.setItem(LAST_REPOSITORY_KEY, repositoryId);
  } catch {
    dashboardLogger.warn('Po could not remember the repository selection for the next page load.');
  }
}
