import { BotAutomationsSettings } from '../../../src/renderer/features/bots/BotAutomationsSettings';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

const selected = { providerId: 'provider', modelId: 'art', sourceAgent: 'pi' as const };

void mountPage({
  route: '/bots',
  host: () => {
    const settings = {
      greeting: true, sharing: true, contextual: false, paused: false, canEdit: true, homeChanged: false,
      voice: ctx.case === 'enabled', photo: ctx.case === 'enabled',
      photoModel: ctx.case === 'enabled' ? selected : null as typeof selected | null,
    };
    const result = () => ({ ...settings, monitor: { active: true, nextAt: Date.now() + 60_000,
      lastDecision: null, readError: false } });
    return {
      onAuthStateChange: subscription('auth'),
      maker: { schedule: {
        list: async () => [], onEvent: subscription('schedule'), getRuntimeState: async () => null,
        companionAutonomous: async (input: { listPhotoModels?: boolean; update?: Partial<typeof settings> }) => {
          if (input.listPhotoModels) return { ...result(), photoModels: [
            { ...selected, name: '故事插画' }, { ...selected, sourceAgent: 'codex', name: '故事插画' },
          ] };
          Object.assign(settings, input.update);
          return result();
        },
      } },
    };
  },
  render: () => <main className="mx-auto max-w-[650px] p-6">
    <BotAutomationsSettings bot={{ id: 'fixture-buddy', name: '示例伙伴' }} />
  </main>,
});
