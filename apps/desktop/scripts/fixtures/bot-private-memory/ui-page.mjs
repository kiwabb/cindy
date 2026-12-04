export default {
  name: 'bot-private-memory', entry: './fixture.tsx', viewport: { width: 440, height: 660 },
  real: 'BotMemorySettings, local private source adapter, MemoryPreviewControl, ProtectedMemoryControl, translations and themed controls',
  notCovered: 'Host metadata, actual IPC/SQLite, real memory and model calls. Host reads return fixture data; preview and nightly work stay off.',
  cases: {
    default: { about: 'Private memory empty state with preview disabled' },
    protected: { about: 'Protected memory and local nightly settings before enabling' },
    shared: { about: 'Another teammate uses this workspace: specific explanation' },
    isolation: { about: 'Private store location could not be verified: specific explanation' },
  },
  async ready(page) { await page.getByRole('button').first().waitFor(); },
  async check(page, ui) {
    await page.getByRole('button', { name: await ui.t('bots.memory.sourcePrivate'), exact: true }).click();
    const normal = ui.case === 'default' || ui.case === 'protected';
    const key = normal ? 'empty' : ui.case === 'shared' ? 'privateWorkspaceConflict' : 'privateIsolationFailed';
    if (normal) await page.getByText(await ui.t(`bots.memory.${key}`), { exact: true }).waitFor();
    else await page.getByRole('alert').filter({ hasText: await ui.t(`bots.memory.${key}`) }).waitFor();
    const enabled = await page.getByRole('switch', { name: await ui.t('bots.memory.previewLabel'), exact: true }).getAttribute('aria-checked');
    if (enabled !== 'false') throw new Error('Preview must remain disabled');
    if (ui.case === 'protected') {
      const heading = page.getByText(await ui.t('bots.memory.protected.nightlyTitle'), { exact: true });
      await heading.waitFor();
      await heading.scrollIntoViewIfNeeded();
      await heading.hover();
      await page.mouse.wheel(0, 520);
    }
    await ui.capture('private');
  },
};
