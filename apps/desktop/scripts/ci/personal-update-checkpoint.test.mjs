import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { checkpointContext, saveCheckpoint, restoreCheckpoint, cleanupCheckpoint } from './personal-update-checkpoint.mjs';

// Test value: the production checkpoint entry points preserve a smoked revision across an upload retry
// and reject partial or unrelated bytes (release-chain recovery contract). Existing release tests do not
// exercise runner storage. Minimal failures are one changed byte, missing marker, or redirected path.
// Tier: isolated unit, tiny temporary files only; no user data, app, credentials, or network.
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const source = 'a'.repeat(40);
const zip = 'cindy-unversioned-arm64.zip';
const dmg = 'cindy-unversioned-arm64.dmg';
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-checkpoint-test-'));
  t.onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, 'workspace');
  const toolCache = path.join(dir, 'tool-cache');
  const desktop = path.join(workspace, 'apps', 'desktop');
  fs.mkdirSync(desktop, { recursive: true }); fs.mkdirSync(toolCache);
  fs.writeFileSync(path.join(desktop, 'personal-update-channel.json'), JSON.stringify({ schemaVersion: 2,
    repository: 'kiwabb/cindy', storageCompatibilityVersion: 1, channels: { 'darwin-arm64': 'personal-macos-arm64' } }));
  const env = { GITHUB_WORKSPACE: workspace, RUNNER_TOOL_CACHE: toolCache, GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1', GITHUB_SHA: source };
  const context = changes => checkpointContext({ ...env, ...changes });
  const artifacts = path.join(desktop, 'release', 'artifacts', 'global', 'unversioned', 'darwin-arm64');
  const run = path.join(toolCache, 'cindy-personal-macos-checkpoints', '123');
  function build() {
    fs.mkdirSync(artifacts, { recursive: true });
    const identity = { schemaVersion: 1, repository: 'kiwabb/cindy', channel: 'personal-macos-arm64', revision: 12301,
      sourceCommit: source, platform: 'darwin', arch: 'arm64', region: 'global', bundleIdentifier: 'com.xd.cindy', storageIdentity: 'b'.repeat(64) };
    const bytes = 'smoked zip';
    fs.writeFileSync(path.join(artifacts, zip), bytes);
    fs.writeFileSync(path.join(artifacts, dmg), 'dmg');
    fs.writeFileSync(path.join(artifacts, 'build-info.json'), JSON.stringify({ personalUpdate: identity, commitSha: source,
      platform: 'darwin', arch: 'arm64', region: 'global', versionless: true, files: [{ name: zip, size: bytes.length, sha256: sha(bytes) }] }));
    fs.writeFileSync(path.join(artifacts, 'personal-update.json'), JSON.stringify({ ...identity, asset: { sha256: sha(bytes), size: bytes.length,
      url: `https://github.com/kiwabb/cindy/releases/download/personal-macos-arm64-r12301/${zip}` } }));
    const names = [zip, dmg, 'build-info.json', 'personal-update.json'];
    fs.writeFileSync(path.join(artifacts, 'SHA256SUMS'), names.map(name => `${sha(fs.readFileSync(path.join(artifacts, name)))}  ${name}\n`).join(''));
  }
  return { dir, context, artifacts, run, build, toolCache };
}

test('absent checkpoint creates output directory for a fresh build', t => {
  const f = fixture(t);
  assert.deepEqual(restoreCheckpoint(f.context()), { reused: false, buildAttempt: '1' });
  assert.equal(fs.statSync(f.artifacts).isDirectory(), true);
});

test('retry restores exact original build and cleanup is scoped to the successful run', t => {
  const f = fixture(t); f.build(); saveCheckpoint(f.context());
  const original = fs.readFileSync(path.join(f.artifacts, 'personal-update.json'), 'utf8');
  fs.rmSync(f.artifacts, { recursive: true });
  const other = path.join(f.toolCache, 'cindy-personal-macos-checkpoints', '124', '1');
  fs.mkdirSync(other, { recursive: true });
  assert.deepEqual(restoreCheckpoint(f.context({ GITHUB_RUN_ATTEMPT: '2' })), { reused: true, buildAttempt: '1' });
  assert.equal(fs.readFileSync(path.join(f.artifacts, 'personal-update.json'), 'utf8'), original);
  assert.equal(JSON.parse(original).revision, 12301);
  cleanupCheckpoint(f.context({ GITHUB_RUN_ATTEMPT: '2' }));
  assert.equal(fs.existsSync(f.run), false); assert.equal(fs.existsSync(other), true);
});

test('other runs never restore a checkpoint and mismatched source fails closed', t => {
  const f = fixture(t); f.build(); saveCheckpoint(f.context());
  fs.rmSync(f.artifacts, { recursive: true });
  assert.deepEqual(restoreCheckpoint(f.context({ GITHUB_RUN_ID: '124', GITHUB_RUN_ATTEMPT: '2' })), { reused: false, buildAttempt: '2' });
  assert.throws(() => restoreCheckpoint(f.context({ GITHUB_RUN_ATTEMPT: '2', GITHUB_SHA: 'c'.repeat(40) })), /provenance/);
  const marker = path.join(f.run, '1', 'checkpoint.json');
  const value = JSON.parse(fs.readFileSync(marker, 'utf8')); value.runId = '124';
  fs.writeFileSync(marker, JSON.stringify(value));
  assert.throws(() => restoreCheckpoint(f.context({ GITHUB_RUN_ATTEMPT: '2' })), /provenance/);
});

test('corruption, incomplete snapshots and existing artifacts fail closed', t => {
  const f = fixture(t); f.build(); saveCheckpoint(f.context());
  const attempt = path.join(f.run, '1');
  assert.throws(() => restoreCheckpoint(f.context({ GITHUB_RUN_ATTEMPT: '2' })), /overwrite/);
  fs.rmSync(f.artifacts, { recursive: true });
  fs.writeFileSync(path.join(attempt, dmg), 'changed');
  assert.throws(() => restoreCheckpoint(f.context({ GITHUB_RUN_ATTEMPT: '2' })), /integrity/);
  fs.rmSync(path.join(attempt, 'checkpoint.json'));
  assert.throws(() => restoreCheckpoint(f.context({ GITHUB_RUN_ATTEMPT: '2' })));
  cleanupCheckpoint(f.context({ GITHUB_RUN_ATTEMPT: '2' }));
  assert.equal(fs.existsSync(attempt), true);
});

test('symlinks cannot redirect checkpoint or output paths', t => {
  const f = fixture(t); f.build(); saveCheckpoint(f.context());
  fs.rmSync(f.artifacts, { recursive: true });
  const external = path.join(f.dir, 'external'); fs.mkdirSync(external);
  fs.symlinkSync(external, f.artifacts, 'dir');
  assert.throws(() => restoreCheckpoint(f.context({ GITHUB_RUN_ATTEMPT: '2' })), /real directory/);
  fs.unlinkSync(f.artifacts);
  fs.unlinkSync(path.join(f.run, '1', dmg));
  fs.symlinkSync(path.join(external, 'file'), path.join(f.run, '1', dmg));
  assert.throws(() => restoreCheckpoint(f.context({ GITHUB_RUN_ATTEMPT: '2' })), /regular file/);
  assert.deepEqual(fs.readdirSync(external), []);
});


test('checksum and build identity changes cannot become a completed checkpoint', t => {
  for (const change of ['sums', 'identity']) {
    const f = fixture(t); f.build();
    if (change === 'sums') fs.writeFileSync(path.join(f.artifacts, 'SHA256SUMS'), 'invalid\n');
    else {
      const file = path.join(f.artifacts, 'build-info.json');
      const info = JSON.parse(fs.readFileSync(file, 'utf8'));
      info.personalUpdate.revision = 12302;
      fs.writeFileSync(file, JSON.stringify(info));
    }
    assert.throws(() => saveCheckpoint(f.context()));
    assert.equal(fs.existsSync(f.run), false);
  }
});