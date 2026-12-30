import { CatalogTarget } from './CatalogTarget.fixture';
import { CloudTarget, SpaceTarget } from './CloudTarget.fixture';
import { Reader } from './ExternalPlugin.fixture';
import { themeStyle } from './plugins.fixture';
import { DetailTarget } from './PluginTarget.fixture';
import { PresetsTarget } from './PresetsTarget.fixture';

/** Match the approved story identity while exercising the production views. */
export function Storefront({ screen, scheme }: { screen: string; scheme: 'light' | 'dark' }) {
  const props = { screen, scheme, scopeSwitch: <SpaceTarget screen={screen} scheme={scheme} /> };
  if (['Playground', 'Installed', 'Discover', 'Search', 'Empty', 'Loading', 'Offline'].includes(screen))
    return <CatalogTarget {...props} />;
  if (screen === 'Cloud' || screen === 'Admin') return <CloudTarget {...props} />;
  if (screen === 'External' || screen === 'Presets' || screen === 'Conflict')
    return (
      <div style={themeStyle(scheme)} className="relative min-h-screen w-screen bg-po-bg text-base text-po-hi">
        {screen === 'External' ? <Reader /> : <PresetsTarget {...props} />}
      </div>
    );
  return <DetailTarget {...props} />;
}
