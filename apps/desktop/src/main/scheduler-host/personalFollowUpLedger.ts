import { lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMPANION_FOLLOW_UP_CLIENT_PREFIX } from '../../shared/companionFollowUpMessage.js';
import { CompanionOutreachLedger } from './companionOutreachLedger.js';

/** Synchronous counterpart used only while the worker holds the shared-schema fence. */
export class PersonalFollowUpLedger {
  private readonly directory: string;
  private readonly identity: CompanionOutreachLedger;

  constructor(ownerRoot: string, botId: string) {
    this.identity = new CompanionOutreachLedger(ownerRoot, botId);
    this.directory = join(ownerRoot, 'companion-follow-ups', botId);
  }

  private claimPath(eventKey: string): string {
    return join(this.directory, this.identity.clientId(eventKey).slice(COMPANION_FOLLOW_UP_CLIENT_PREFIX.length) + '.claim');
  }

  hasClaim(eventKey: string): boolean {
    try { lstatSync(this.claimPath(eventKey)); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  claim(eventKey: string): boolean {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    try { writeFileSync(this.claimPath(eventKey), '', { flag: 'wx', mode: 0o600 }); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
  }

  readPublications(after: number): Array<readonly [string, number]> {
    let entries: string[];
    try { entries = readdirSync(this.directory); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    return entries.flatMap(filename => {
      const match = /^((?:auto-)?[a-f0-9]{64})\.(\d+)\.sent$/.exec(filename);
      if (!match || Number(match[2]) < after) return [];
      return [[COMPANION_FOLLOW_UP_CLIENT_PREFIX + match[1], Number(match[2])] as const];
    });
  }

  recordPublication(eventKey: string, createdAt: number): void {
    const hash = this.identity.clientId(eventKey).slice(COMPANION_FOLLOW_UP_CLIENT_PREFIX.length);
    writeFileSync(join(this.directory, `${hash}.${createdAt}.sent`), '', { mode: 0o600 });
  }
}
