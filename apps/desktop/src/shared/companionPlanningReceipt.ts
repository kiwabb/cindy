export type CompanionPlanningReceiptStatus = 'pending' | 'saved' | 'not_saved' | 'conflict' | 'unknown';

/** Only field projected to the renderer. Operation identity stays in Main. */
export function isCompanionPlanningTool(name: unknown): boolean {
  return name === 'mcp__cindy_helper__companion_planning' || name === 'mcp:cindy_helper:companion_planning';
}
