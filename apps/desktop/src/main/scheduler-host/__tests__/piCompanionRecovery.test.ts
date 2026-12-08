import { afterEach, describe, expect, it, vi } from 'vitest';
import { retainPiCompanionRecovery } from '../piCompanionRecovery.js';

afterEach(() => vi.useRealTimers());

describe('Pi companion recovery', () => {
  // tier: unit; an uncertain publication must retain its fences until a durable terminal result.
  it('retains fences while blocked and releases once the journal settles', async () => {
    vi.useFakeTimers();
    const recover = vi.fn()
      .mockResolvedValueOnce({ status: 'blocked' })
      .mockResolvedValueOnce({ status: 'abandoned' });
    const release = vi.fn();
    retainPiCompanionRecovery('blocked-recovery', { recover, release });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(release).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith('abandoned');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(recover).toHaveBeenCalledTimes(2);
  });

  // tier: unit; a transient read failure must not release a possibly committed native branch.
  it('keeps fences after an error and releases after a confirmed receipt', async () => {
    vi.useFakeTimers();
    const recover = vi.fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValueOnce({ status: 'committed' });
    const release = vi.fn();
    retainPiCompanionRecovery('error-recovery', { recover, release });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(release).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledWith('committed');
  });

  // tier: unit; an account switch retires the old writer rather than retrying with a new owner.
  it('retires the old scope without replaying its transaction', async () => {
    vi.useFakeTimers();
    const recover = vi.fn().mockResolvedValue({ status: 'committed' });
    const release = vi.fn();
    const retire = vi.fn().mockResolvedValue(undefined);
    retainPiCompanionRecovery('old-owner', { recover, release, isCurrent: () => false, retire });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(retire).toHaveBeenCalledOnce();
    expect(recover).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });
});
