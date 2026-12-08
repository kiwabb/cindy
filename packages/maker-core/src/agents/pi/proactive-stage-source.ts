/** Trusted extension loaded only by the isolated companion generation runtime. */
export const PI_PROACTIVE_STAGE_EXTENSION_SOURCE = String.raw`
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
export default function proactiveStage(pi: ExtensionAPI) {
  const disableTools = () => { pi.setActiveTools([]); };
  pi.on('session_start', disableTools);
  pi.on('before_agent_start', (event) => {
    disableTools();
    // Pi suppresses its normal skills section when no read/bash tool is
    // active. Preserve the already-resolved native catalog as metadata only;
    // do not discover additional skills or make their files callable.
    const skills = event.systemPromptOptions.skills.filter((skill) => !skill.disableModelInvocation);
    if (skills.length === 0) return;
    const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
    const lines = [
      'Native skill metadata is included as context only. Tools are disabled; do not load or execute skill files.',
      '<available_skills>',
    ];
    for (const skill of skills) {
      lines.push('  <skill>');
      lines.push('    <name>' + escape(skill.name) + '</name>');
      lines.push('    <description>' + escape(skill.description) + '</description>');
      lines.push('    <location>' + escape(skill.filePath) + '</location>');
      lines.push('  </skill>');
    }
    lines.push('</available_skills>');
    return { systemPrompt: event.systemPrompt + '\n\n<readonly_skill_metadata>\n'
      + lines.join('\n') + '\n</readonly_skill_metadata>' };
  });
  pi.on('tool_call', () => ({ block: true, reason: 'Tools are unavailable for this internal text-only turn.' }));
  pi.on('agent_before_settle', (event, ctx) => {
    if (event.outcome !== 'completed') return;
    const branch = ctx.sessionManager.getBranch();
    const trigger = [...branch].reverse().find((entry) => entry.type === 'message' && entry.message?.role === 'user');
    if (!trigger || typeof trigger.id !== 'string') return;
    return { entries: [...event.entries, { type: 'context_edit', targetId: trigger.id, replacement: null }] };
  });
}
`;
