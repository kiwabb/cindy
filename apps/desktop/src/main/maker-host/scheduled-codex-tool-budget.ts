const MAX_DESCRIPTION_BYTES = 1_048_576;

export function assertScheduledCodexToolBudget(
  payload: unknown,
  onOversize?: (tool: { index: number; name: string; bytes: number }) => void,
): void {
  if (!payload || typeof payload !== 'object') return;
  const { tools } = payload as { tools?: unknown };
  if (!Array.isArray(tools)) return;
  for (const [index, tool] of tools.entries()) {
    if (!tool || typeof tool.description !== 'string') continue;
    const bytes = Buffer.byteLength(tool.description, 'utf8');
    if (bytes <= MAX_DESCRIPTION_BYTES) continue;
    const name = typeof tool.name === 'string' && /^[a-zA-Z0-9_.-]{1,100}$/.test(tool.name)
      ? tool.name : 'unknown';
    onOversize?.({ index, name, bytes });
    throw new Error('SCHEDULED_CODEX_TOOL_DESCRIPTION_TOO_LARGE');
  }
}
