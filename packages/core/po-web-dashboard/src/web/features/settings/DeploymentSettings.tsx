import { useT } from '@agimon-ai/po-core/web';
import {
  ArrowUpRightIcon,
  Button,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsTitle,
} from '@agimon-ai/po-web-components';

const deployUrl =
  'https://deploy.workers.cloudflare.com/?url=https://github.com/agimon-ai/po/tree/main/templates/po-cloudflare-worker/';
const services = ['images', 'providers', 'codemode'] as const;

export function DeploymentSettings() {
  const t = useT();
  return (
    <SettingsPage>
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.settings.section.deployment.label', 'Deployment')}</SettingsTitle>
        <SettingsDescription>
          {t(
            'webDashboard.settings.deployment.summary',
            'Run a new Po host in your Cloudflare account. Your local sessions, files and provider keys stay on this computer.',
          )}
        </SettingsDescription>
      </SettingsHeader>
      <SettingsCard className="flex flex-col items-start gap-5 divide-y-0 p-5">
        <div className="space-y-1">
          <h3 className="text-lg font-semibold text-po-hi">Cloudflare Workers</h3>
          <p className="text-base text-po-dim">
            {t(
              'webDashboard.settings.deployment.requirements',
              'Use GitHub and one Cloudflare account for all four Workers. Keep the suggested names. Stop if any name is already in use.',
            )}
          </p>
        </div>
        <ol className="max-w-[60ch] list-decimal space-y-3 pl-5 text-base leading-relaxed text-po-text">
          <li>
            {t(
              'webDashboard.settings.deployment.prepare',
              'Save three different random 64-character passwords in your password manager: one owner token and two encryption keys.',
            )}
          </li>
          <li>
            {t(
              'webDashboard.settings.deployment.setup',
              'Deploy these private Workers first. Wait for all three builds to finish.',
            )}
            <div className="mt-2 flex flex-wrap gap-2">
              {services.map((service) => (
                <Button key={service} asChild variant="outline" className="min-h-11">
                  <a href={deployUrl + service} target="_blank" rel="noopener noreferrer">
                    po-cloudflare-{service}
                    <ArrowUpRightIcon aria-hidden className="size-4" />
                  </a>
                </Button>
              ))}
            </div>
          </li>
          <li>
            {t(
              'webDashboard.settings.deployment.signIn',
              'Deploy the Po host with your three secrets. Open its URL, sign in with the owner token and add a provider in AI settings.',
            )}
          </li>
        </ol>
        <Button asChild variant="primary" className="min-h-11">
          <a href={deployUrl + 'main'} target="_blank" rel="noopener noreferrer">
            {t('webDashboard.settings.deployment.action', 'Deploy Po host to Cloudflare')}
            <ArrowUpRightIcon aria-hidden className="size-4" />
          </a>
        </Button>
      </SettingsCard>
    </SettingsPage>
  );
}
