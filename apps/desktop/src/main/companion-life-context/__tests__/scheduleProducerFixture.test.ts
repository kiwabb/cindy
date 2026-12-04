import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCompanionLifeScheduleReader } from '../../maker-ipc/companionLifeSchedule.js';

// A purpose-built synthetic stand-in: only the patch anchors, full-day validation,
// SOUL binding and atomic no-overwrite publication model are represented here.
// It is not a copy or execution of the private workspace generator.
const fixtureScript = `import { createHash } from 'node:crypto';
import { linkSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs';
const [target, soul, expected] = process.argv.slice(2);
const soulSha256 = createHash('sha256').update(soul.trim()).digest('hex');
if (soulSha256 !== expected) throw new Error('SOUL changed');
function validate(raw) {
  if (!Array.isArray(raw) || raw.length !== 2 || raw[0].start !== '00:00' || raw[0].end !== raw[1].start || raw[1].end !== '24:00') throw new Error('invalid slots');
  return raw.map(({start,end,activity}) => {
    if (typeof activity !== 'string' || !activity.trim()) throw new Error('invalid activity');
    return {start,end,activity:activity.trim()};
  });
}
function readPlan() { try { return readFileSync(target, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } }
function save() {
  if (readPlan()) return false;
  const activities = validate(JSON.parse(readFileSync(0, 'utf8')));
  let provenance;
  provenance = {rule:'current-soul-v1',soulSha256};
  const temp = target + '.pending';
  try {
    writeFileSync(temp,JSON.stringify({date:'2026-11-20',timezone:'Asia/Shanghai',kind:'plan',activities,provenance}),{flag:'wx'});
    linkSync(temp,target);
  } finally { try { rmSync(temp); } catch {} }
}
save();
`;
const here = path.dirname(fileURLToPath(import.meta.url));
const patchPath = path.resolve(here, '../producer-candidate/life-schedule.patch');
const helperPath = path.resolve(here, '../scheduleOutput.mjs');
let root:string, workspace:string, script:string, target:string;
const soul='synthetic companion SOUL';
const digest=createHash('sha256').update(soul).digest('hex');
const slots=[{start:'00:00',end:'09:00',activity:'rest',outfit:'jacket',location:'studio'},{start:'09:00',end:'24:00',activity:'sketch'}];
const run=(input:unknown, expected=digest)=>spawnSync(process.execPath,[script,target,soul,expected],{input:JSON.stringify(input),encoding:'utf8'});
beforeEach(async()=>{
  root=await realpath(await mkdtemp(path.join(os.tmpdir(),'cindy-schedule-producer-fixture-')));
  workspace=path.join(root,'bots','synthetic','workspace');script=path.join(workspace,'scripts','life-schedule.mjs');
  target=path.join(workspace,'life-schedule','2026-11-20.json');
  await mkdir(path.dirname(script),{recursive:true});await mkdir(path.dirname(target),{recursive:true});await mkdir(path.join(workspace,'.cindy'));
  await writeFile(script,fixtureScript);await writeFile(path.join(workspace,'.cindy','companion-life-schedule.json'),JSON.stringify({version:1,timezone:'Asia/Shanghai'}));
  await copyFile(helperPath,path.join(workspace,'scripts','companion-schedule-output.mjs'));
  execFileSync('git',['apply','--unsafe-paths','--recount','-p1',patchPath],{cwd:workspace,stdio:'pipe'});
});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});
describe('synthetic schedule producer with candidate patch',()=>{
  it('publishes validated optional fields and the SOUL-bound reader selects the current slot',async()=>{
    expect(run(slots).status).toBe(0);
    const saved=JSON.parse(await readFile(target,'utf8'));
    expect(saved.activities).toEqual(slots);
    const reader=createCompanionLifeScheduleReader({ownerRoot:root,botHome:path.join(root,'bots','synthetic'),now:()=>new Date('2026-11-20T00:00:00Z'),isCurrent:()=>true});
    expect(await reader(soul)).toMatchObject({activity:'rest',outfit:'jacket',location:'studio'});
    expect(await reader('other synthetic soul')).toBeUndefined();
    expect(run(slots).status).toBe(0);
    expect(JSON.parse(await readFile(target,'utf8'))).toEqual(saved);
  });
  it('rejects invalid detail and stale SOUL before publishing',async()=>{
    expect(run([{...slots[0],outfit:'bad\nfield'},slots[1]]).status).not.toBe(0);
    expect(run(slots,'0'.repeat(64)).status).not.toBe(0);
    await expect(readFile(target)).rejects.toMatchObject({code:'ENOENT'});
    await expect(readFile(target+'.pending')).rejects.toMatchObject({code:'ENOENT'});
  });
});
