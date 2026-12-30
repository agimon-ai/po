import type { t as translate } from '@agimon-ai/po-core/web';
import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';

/**
 * Listed only while the po-browse web plugin is installed. Read by
 * browse-tool on every launch, from the global `browse` key. Each dropdown's
 * first entry is the host's unset item, labelled with what unset means.
 */
export function browseSettingsSection(t: typeof translate): SettingsSectionContribution {
  return {
    id: 'browser-control',
    get label() {
      return t('browse.settings.controlLower', 'browser control');
    },
    get detail() {
      return t(
        'browse.ui.chooseWhichBrowserPoOpensForWebTasksAndWhatHappensIfItCannotStart',
        'choose which browser Po opens for web tasks, and what happens if it cannot start',
      );
    },
    order: 50,
    fields: [
      {
        id: 'engine',
        get label() {
          return t('browse.ui.browserEngine', 'Browser engine');
        },
        kind: 'select',
        keyPath: ['browse', 'engine'],
        get placeholder() {
          return t('browse.ui.defaultPlaywrightChromium', 'Default (Playwright Chromium)');
        },
        get detail() {
          return t(
            'browse.ui.cloakbrowserGivesEachProfileItsOwnSteadyFingerprintChangesApplyToTheNextBrowserPoOpens',
            'CloakBrowser gives each profile its own steady fingerprint. Changes apply to the next browser Po opens.',
          );
        },
        options: [
          { value: 'cloak', label: 'CloakBrowser' },
          { value: 'chrome-for-testing', label: 'Chrome for Testing' },
        ],
      },
      {
        id: 'fallback',
        get label() {
          return t('browse.ui.ifCloakBrowserCanTStart', "If CloakBrowser can't start");
        },
        kind: 'select',
        keyPath: ['browse', 'fallback'],
        get placeholder() {
          return t('browse.ui.defaultStopAndShowTheError', 'Default (stop and show the error)');
        },
        get detail() {
          return t(
            'browse.ui.chromeForTestingWorksWithoutFingerprintProtectionPoSaysSoEachTimeItFallsBack',
            'Chrome for Testing works without fingerprint protection. Po says so each time it falls back.',
          );
        },
        options: [
          {
            value: 'chrome-for-testing',
            get label() {
              return t('browse.ui.useChromeForTesting', 'Use Chrome for Testing');
            },
          },
        ],
      },
    ],
  };
}
