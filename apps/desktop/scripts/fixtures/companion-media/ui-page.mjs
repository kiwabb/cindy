import assert from 'node:assert/strict';

export default {
  name: 'companion-media',
  entry: './fixture.tsx',
  viewport: { width: 740, height: 950 },
  real: 'BotAutomationsSettings, production controls, theme tokens, and translations',
  notCovered: 'Account login, real media-model discovery, paid synthesis, persistence and remote delivery',
  stubs: {
    'src/renderer/contexts/AuthContext': `export function useAuth() { return { dataOwnerId: 'fixture-owner', dataOwnerGeneration: 1 }; }`,
  },
  cases: {
    default: { about: 'Legacy buddy: voice and images are off; image opt-in requires a selected route' },
    enabled: { about: 'Owner selected the speech setting and an explicit model connection' },
  },
  async ready(page) {
    await page.getByRole('switch').first().waitFor();
  },
  async check(page, ui) {
    const voice = page.getByRole('switch', { name: await ui.t('bots.automations.autonomous.voice') });
    const photo = page.getByRole('switch', { name: await ui.t('bots.automations.autonomous.photo') });
    assert.equal(await voice.getAttribute('aria-checked'), ui.case === 'enabled' ? 'true' : 'false');
    assert.equal(await photo.getAttribute('aria-checked'), ui.case === 'enabled' ? 'true' : 'false');
    if (ui.case === 'enabled') return;
    assert.equal(await photo.isDisabled(), true);
    await page.getByRole('combobox', { name: await ui.t('bots.automations.autonomous.photoModel') }).click();
    await page.getByRole('option', { name: /故事插画.*pi/ }).waitFor();
    await ui.capture('model-options');
    await page.getByRole('option', { name: /故事插画.*pi/ }).click();
    await photo.waitFor();
    assert.equal(await photo.getAttribute('aria-checked'), 'true');
    await ui.capture('model-selected');
  },
};
