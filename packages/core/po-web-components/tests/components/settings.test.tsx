import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
  SettingsActions,
  SettingsCard,
  SettingsDescription,
  SettingsField,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  SettingsTitle,
} from '../../src/exports';

describe('Settings kit', () => {
  it('labels each section by its own title and lets a row become a list item', () => {
    const html = renderToStaticMarkup(
      <SettingsPage>
        <SettingsHeader>
          <SettingsTitle>Images</SettingsTitle>
          <SettingsDescription>How large an image can be.</SettingsDescription>
        </SettingsHeader>
        {['Theme', 'Layout'].map((title) => (
          <SettingsSection key={title}>
            <SettingsSectionHeader>
              <SettingsSectionTitle>{title}</SettingsSectionTitle>
              <SettingsSectionDescription>About {title}.</SettingsSectionDescription>
            </SettingsSectionHeader>
            <SettingsCard asChild>
              <ul>
                <SettingsRow asChild>
                  <li>
                    <SettingsRowText>
                      <SettingsRowTitle>Row</SettingsRowTitle>
                      <SettingsRowDescription>Detail</SettingsRowDescription>
                    </SettingsRowText>
                  </li>
                </SettingsRow>
              </ul>
            </SettingsCard>
            <SettingsActions>
              <SettingsNote>Saved.</SettingsNote>
            </SettingsActions>
          </SettingsSection>
        ))}
      </SettingsPage>,
    );

    const sections = [...html.matchAll(/<section[^>]*aria-labelledby="([^"]+)"/g)].map((match) => match[1]);
    const titles = [...html.matchAll(/<h3[^>]*id="([^"]+)"/g)].map((match) => match[1]);
    expect(sections).toHaveLength(2);
    expect(titles).toEqual(sections);
    expect(new Set(sections).size).toBe(2);
    expect(html).toMatch(/<ul[^>]*data-slot="settings-card"/);
    expect(html).toMatch(/<li[^>]*data-slot="settings-row"/);
  });

  it('ties a field label to its control and marks only changed rows', () => {
    const html = renderToStaticMarkup(
      <SettingsCard>
        <SettingsField id="host" label="Host" description="Where it lives.">
          <input id="host" />
        </SettingsField>
        <SettingsRow changed>Set here</SettingsRow>
      </SettingsCard>,
    );

    expect(html).toContain('<label for="host">Host</label>');
    expect(html.match(/data-changed="true"/g)).toHaveLength(1);
  });
});
