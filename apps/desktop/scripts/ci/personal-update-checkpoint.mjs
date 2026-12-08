#!/usr/bin/env node
/* global process, Buffer */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { validatePersonalIdentity, validatePersonalManifest } from '../../src/main/personal-update/contract.mjs';
import { personalReleaseAssets } from './personal-update-artifacts.mjs';
import { personalRevisionForRun, readPersonalUpdatePolicy } from './personal-update-metadata.mjs';

const markerName = 'checkpoint.json';
const noFollow = fs.constants.O_NOFOLLOW || 0;

function directory(dir, create = false) {
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Checkpoint path must be a real directory');
}

// Check each component beneath the trusted runner-provided root, never following a symlink.
function descend(root, parts, create = false) {
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    directory(current, create);
  }
  return current;
}

function regular(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Checkpoint requires a private regular file');
  return stat;
}

function digest(file) {
  const before = regular(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
  const hash = createHash('sha256');
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.dev !== before.dev || actual.ino !== before.ino || actual.nlink !== 1) throw new Error('Checkpoint file changed');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) !== 0) hash.update(buffer.subarray(0, count));
    const after = fs.fstatSync(fd);
    if (after.size !== actual.size || after.mtimeMs !== actual.mtimeMs || after.ctimeMs !== actual.ctimeMs) throw new Error('Checkpoint file changed');
    return { size: actual.size, sha256: hash.digest('hex') };
  } finally { fs.closeSync(fd); }
}

function readText(file) {
  const before = regular(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== before.dev || actual.ino !== before.ino) throw new Error('Checkpoint file changed');
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}

function readJson(file) {
  return JSON.parse(readText(file));
}

function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function copyFile(source, destination) {
  const before = regular(source);
  const input = fs.openSync(source, fs.constants.O_RDONLY | noFollow);
  try {
    const actual = fs.fstatSync(input);
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== before.dev || actual.ino !== before.ino) throw new Error('Checkpoint file changed');
    const output = fs.openSync(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o600);
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let count;
      while ((count = fs.readSync(input, buffer, 0, buffer.length, null)) !== 0) {
        let written = 0;
        while (written < count) written += fs.writeSync(output, buffer, written, count - written);
      }
      fs.fsyncSync(output);
    } finally { fs.closeSync(output); }
  } finally { fs.closeSync(input); }
}

/** Derive all paths and provenance exclusively from the runner environment. */
export function checkpointContext(env = process.env) {
  const { GITHUB_WORKSPACE: workspace, RUNNER_TOOL_CACHE: toolCache, GITHUB_RUN_ID: runId,
    GITHUB_RUN_ATTEMPT: attempt, GITHUB_SHA: sourceCommit } = env;
  if (!workspace || !toolCache || !path.isAbsolute(workspace) || !path.isAbsolute(toolCache)) throw new Error('Runner workspace and tool cache are required');
  personalRevisionForRun(runId, attempt);
  if (!/^[a-f0-9]{40}$/.test(sourceCommit || '')) throw new Error('Invalid checkpoint source commit');
  const workspaceRoot = fs.realpathSync(workspace);
  const cacheRoot = fs.realpathSync(toolCache);
  if (cacheRoot === workspaceRoot || cacheRoot.startsWith(`${workspaceRoot}${path.sep}`)) throw new Error('Checkpoint cache must be outside the workspace');
  const desktopRoot = descend(workspaceRoot, ['apps', 'desktop']);
  return { workspaceRoot, cacheRoot, desktopRoot, runId, attempt, sourceCommit,
    artifactParts: ['release', 'artifacts', 'global', 'unversioned', 'darwin-arm64'] };
}

function artifactDir(context, create = false) {
  return descend(context.desktopRoot, context.artifactParts, create);
}
function runDir(context, create = false) {
  return descend(context.cacheRoot, ['cindy-personal-macos-checkpoints', context.runId], create);
}
function exists(file) {
  try { fs.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function validateArtifacts(dir, context, attempt, expectedFiles) {
  const policy = readPersonalUpdatePolicy(context.desktopRoot, 'darwin', 'arm64');
  if (policy.channel !== 'personal-macos-arm64') throw new Error('Checkpoint requires the Mac personal channel');
  const assets = personalReleaseAssets(policy);
  const files = Object.fromEntries(assets.files.map(name => [name, digest(path.join(dir, name))]));
  if (expectedFiles && !isDeepStrictEqual(files, expectedFiles)) throw new Error('Checkpoint file integrity mismatch');
  const info = readJson(path.join(dir, 'build-info.json'));
  const manifest = validatePersonalManifest(readJson(path.join(dir, 'personal-update.json')), policy);
  const identity = validatePersonalIdentity(info.personalUpdate, policy);
  if (!isDeepStrictEqual(identity, validatePersonalIdentity(manifest, policy)) || identity.sourceCommit !== context.sourceCommit
    || identity.revision !== personalRevisionForRun(context.runId, attempt) || info.commitSha !== identity.sourceCommit
    || info.platform !== 'darwin' || info.arch !== 'arm64' || info.region !== 'global' || info.versionless !== true
    || !Array.isArray(info.files)) throw new Error('Checkpoint build identity mismatch');
  const zipFiles = info.files.filter(file => typeof file?.name === 'string' && file.name.endsWith('.zip'));
  const zip = files[assets.zip];
  if (zipFiles.length !== 1 || zipFiles[0].name !== assets.zip || zipFiles[0].size !== zip.size
    || zipFiles[0].sha256 !== zip.sha256 || manifest.asset.size !== zip.size || manifest.asset.sha256 !== zip.sha256
    || manifest.asset.url !== `https://github.com/${policy.repository}/releases/download/${policy.channel}-r${identity.revision}/${assets.zip}`) {
    throw new Error('Checkpoint ZIP identity mismatch');
  }
  const sums = readText(path.join(dir, 'SHA256SUMS'));
  const expectedSums = assets.files.filter(name => name !== 'SHA256SUMS').map(name => `${files[name].sha256}  ${name}\n`).join('');
  if (sums !== expectedSums) throw new Error('Checkpoint checksums mismatch');
  return files;
}

function validateCheckpoint(dir, context, attempt) {
  directory(dir);
  const marker = readJson(path.join(dir, markerName));
  if (marker.schemaVersion !== 1 || marker.runId !== context.runId || marker.attempt !== attempt
    || marker.sourceCommit !== context.sourceCommit || !marker.files || typeof marker.files !== 'object') {
    throw new Error('Checkpoint provenance mismatch');
  }
  validateArtifacts(dir, context, attempt, marker.files);
  return marker;
}

/** Save an immutable snapshot after the build, official smoke and checksum creation succeed. */
export function saveCheckpoint(context) {
  const source = artifactDir(context);
  const files = validateArtifacts(source, context, context.attempt);
  const run = runDir(context, true);
  const target = path.join(run, context.attempt);
  fs.mkdirSync(target, { mode: 0o700 });
  syncDirectory(run);
  for (const name of Object.keys(files)) copyFile(path.join(source, name), path.join(target, name));
  validateArtifacts(target, context, context.attempt, files);
  const marker = { schemaVersion: 1, runId: context.runId, attempt: context.attempt, sourceCommit: context.sourceCommit, files };
  const temporary = path.join(target, 'checkpoint.json.tmp');
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(marker)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, path.join(target, markerName));
  syncDirectory(target);
}

/** Restore only a complete, verified earlier attempt from this same run. */
export function restoreCheckpoint(context) {
  const root = path.join(context.cacheRoot, 'cindy-personal-macos-checkpoints');
  if (!exists(root)) { artifactDir(context, true); return { reused: false, buildAttempt: context.attempt }; }
  directory(root);
  const run = path.join(root, context.runId);
  if (!exists(run)) { artifactDir(context, true); return { reused: false, buildAttempt: context.attempt }; }
  directory(run);
  const attempts = fs.readdirSync(run).map(name => {
    if (!/^[1-9]\d*$/.test(name) || Number(name) >= 100) throw new Error('Invalid checkpoint attempt directory');
    return name;
  }).filter(name => Number(name) < Number(context.attempt)).sort((a, b) => Number(b) - Number(a));
  if (!attempts.length) { artifactDir(context, true); return { reused: false, buildAttempt: context.attempt }; }
  // Any interrupted or corrupt earlier snapshot is an error, not a cache miss.
  const markers = attempts.map(attempt => validateCheckpoint(path.join(run, attempt), context, attempt));
  const attempt = attempts[0];
  const source = path.join(run, attempt);
  const destination = artifactDir(context, true);
  for (const name of Object.keys(markers[0].files)) {
    if (exists(path.join(destination, name))) throw new Error('Refusing to overwrite existing artifact');
  }
  for (const name of Object.keys(markers[0].files)) copyFile(path.join(source, name), path.join(destination, name));
  validateArtifacts(destination, context, attempt, markers[0].files);
  const after = validateCheckpoint(source, context, attempt);
  if (!isDeepStrictEqual(markers[0], after)) throw new Error('Checkpoint changed during restore');
  return { reused: true, buildAttempt: attempt };
}

/** Remove only completed snapshots for the current run after successful upload. */
export function cleanupCheckpoint(context) {
  const root = path.join(context.cacheRoot, 'cindy-personal-macos-checkpoints');
  if (!exists(root)) return;
  directory(root);
  const run = path.join(root, context.runId);
  if (!exists(run)) return;
  directory(run);
  for (const attempt of fs.readdirSync(run)) {
    if (!/^[1-9]\d*$/.test(attempt) || Number(attempt) >= 100) throw new Error('Invalid checkpoint attempt directory');
    const dir = path.join(run, attempt);
    directory(dir);
    if (!exists(path.join(dir, markerName))) continue;
    validateCheckpoint(dir, context, attempt);
    fs.rmSync(dir, { recursive: true });
  }
  if (fs.readdirSync(run).length === 0) fs.rmdirSync(run);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const context = checkpointContext();
  const command = process.argv[2];
  if (command === 'restore') {
    const result = restoreCheckpoint(context);
    if (!process.env.GITHUB_OUTPUT) throw new Error('GITHUB_OUTPUT is required');
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `reused=${result.reused}\nbuild_attempt=${result.buildAttempt}\n`);
  } else if (command === 'save') saveCheckpoint(context);
  else if (command === 'cleanup') cleanupCheckpoint(context);
  else throw new Error('Usage: personal-update-checkpoint.mjs restore|save|cleanup');
}
