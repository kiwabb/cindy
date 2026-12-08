import { expect, it } from 'vitest';
import { createCompanionOutreachDiagnostics, type CompanionOutreachDiagnosticReason } from '../companionOutreachDiagnostics.js';

// Unit: the local logging privacy and rate-limit contract is independent of the
// host's integration lifecycle. Existing host tests cannot exercise its clock or
// arbitrary input directly; repeated private IDs and rapid outcome changes are
// the minimal inputs that could leak context or hide delivery/failure transitions.
it('throttles repeated reasons independently but reports each changed reason immediately', () => {
  let time = 0;
  const logs: Array<[string, CompanionOutreachDiagnosticReason]> = [];
  const diagnostics = createCompanionOutreachDiagnostics((bot, reason) => logs.push([bot, reason]), () => time);
  diagnostics.record('private bot one', 'paused');
  diagnostics.record('private bot one', 'quiet-hours');
  diagnostics.record('private bot two', 'busy');
  expect(logs.map(([, reason]) => reason)).toEqual(['paused', 'quiet-hours', 'busy']);
  expect(logs[0][0]).not.toBe(logs[2][0]);

  diagnostics.record('private bot one', 'delivered');
  diagnostics.record('private bot one', 'delivered');
  diagnostics.record('private bot one', 'generation-failed');
  diagnostics.record('private bot one', 'publication-failed');
  diagnostics.record('private bot one', 'paused');
  expect(logs.map(([, reason]) => reason)).toEqual(['paused', 'quiet-hours', 'busy', 'delivered', 'generation-failed', 'publication-failed', 'paused']);

  time = 30 * 60 * 1000 - 1;
  diagnostics.record('private bot one', 'paused');
  expect(logs).toHaveLength(7);
  time += 1;
  diagnostics.record('private bot one', 'paused');
  expect(logs[7]).toEqual([logs[0][0], 'paused']);
});

it('emits only opaque identifiers and bounded reasons, and stops after cleanup', () => {
  const logs: Array<[string, CompanionOutreachDiagnosticReason]> = [];
  const diagnostics = createCompanionOutreachDiagnostics((bot, reason) => logs.push([bot, reason]), () => 0);
  const privateText = 'account /path message and model response';
  diagnostics.record(privateText, privateText as CompanionOutreachDiagnosticReason);
  expect(logs).toEqual([[expect.stringMatching(/^[0-9a-f]{16}$/), 'unknown-failure']]);
  expect(JSON.stringify(logs)).not.toContain(privateText);
  diagnostics.stop();
  diagnostics.record(privateText, 'delivered');
  expect(logs).toHaveLength(1);
  const restarted: string[] = [];
  createCompanionOutreachDiagnostics(bot => restarted.push(bot), () => 0).record(privateText, 'paused');
  expect(restarted).toEqual([logs[0][0]]);
});
