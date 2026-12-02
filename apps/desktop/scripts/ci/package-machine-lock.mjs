// =============================================================================
// package-machine-lock.mjs — 一台机器同一时间只跑一个桌面端打包
//
// 一次打包要 6 GB 以上内存。两个打包同时跑（例如 CI runner 的发布打包撞上
// 另一个 checkout 里手动启动的打包）会把 16 GB 的机器挤进交换区，两边都从
// 几分钟拖到半小时。后来的打包在这里等前一个结束。
//
// 这把锁只为省资源，不保护任何数据：各 checkout 的产物目录互不相干。所以拿不到
// 锁文件（目录不可写等）时只提示并继续打包，不让打包失败。
// =============================================================================

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const POLL_MS = 5_000;
// A lock file is briefly empty between its creation and the write of the owner's pid.
const UNREADABLE_GRACE_MS = 10_000;

/** One fixed path per machine. `os.tmpdir()` follows TMPDIR, which differs between shells. */
export function packageMachineLockPath(platform = process.platform) {
  return path.join(platform === 'win32' ? os.tmpdir() : '/tmp', 'cindy-desktop-package.lock');
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists and belongs to another user.
    return err.code === 'EPERM';
  }
}

function readLock(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const pid = Number.parseInt(raw, 10);
    return { raw, pid: Number.isInteger(pid) && pid > 0 ? pid : null, ageMs: Date.now() - fs.statSync(lockPath).mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Waits until no other package build holds the machine, then takes the lock.
 * Returns a function that releases it. Never rejects: when the lock file cannot be
 * used, packaging goes ahead without it.
 */
export async function acquirePackageMachineLock({
  lockPath = packageMachineLockPath(),
  pid = process.pid,
  isAlive = processIsAlive,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = console.log,
} = {}) {
  const release = () => {
    if (readLock(lockPath)?.pid === pid) fs.rmSync(lockPath, { force: true });
  };
  let announced = false;
  try {
    for (;;) {
      try {
        fs.writeFileSync(lockPath, `${pid}\n`, { flag: 'wx' });
        return release;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
      const held = readLock(lockPath);
      if (!held) continue;
      const abandoned = held.pid === null ? held.ageMs > UNREADABLE_GRACE_MS : !isAlive(held.pid);
      if (abandoned) {
        // Only clear the lock that was just judged abandoned, not one a new build took meanwhile.
        if (readLock(lockPath)?.raw === held.raw) fs.rmSync(lockPath, { force: true });
        continue;
      }
      if (!announced) {
        log(`==> 这台机器上已有桌面端打包在运行(pid ${held.pid ?? '未知'}),等它结束后再开始...`);
        announced = true;
      }
      await wait(POLL_MS);
    }
  } catch (err) {
    log(`==> 无法使用打包锁 ${lockPath}(${err.code ?? err.message}),不等待其它打包,直接开始。`);
    return () => {};
  }
}
