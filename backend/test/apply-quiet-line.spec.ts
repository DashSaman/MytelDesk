/**
 * services/dialplan, the quiet line: no apply of the PBX configuration while calls are up.
 * Measured on the owner's server (2026-12-01): four applies landed in the middle of live calls
 * and reloaded Asterisk under them. An apply now waits for a free line, is put off when the line
 * stays busy, and is run in the background once no call is up.
 *
 * Nothing here reaches a PBX: AMI and child_process are mocked, and test/setup/no-host-commands
 * would fail the spec if the real apply ran.
 */

jest.mock('../src/db/db-manager', () => ({ getSetting: jest.fn(async (_k: string, d: unknown) => d) }));
jest.mock('../src/services/sip-push', () => ({ amiAction: jest.fn() }));
const mockExecFile = jest.fn();
jest.mock('child_process', () => ({ execFile: (...a: unknown[]) => mockExecFile(...a) }));

import * as sipPush from '../src/services/sip-push';
import {
  activeChannelCount,
  applyNotDoneMessage,
  clearDeferredApplies,
  DEFERRED_APPLY_MESSAGE,
  DEFERRED_APPLY_MAX_SECONDS,
  DEFERRED_APPLY_POLL_SECONDS,
  deferredApplyKinds,
  parseActiveChannelCount,
  reloadAsteriskSipDetail,
  waitForQuietLine,
} from '../src/services/dialplan';

const mocked = (fn: unknown) => fn as jest.Mock;
const ami = mocked(sipPush.amiAction);
/** AMI's answer to `core show channels count`. */
const count = (n: number) => Promise.resolve({ response: { Response: 'Success', Output: `${n} active channels` }, events: [] });
/** A command that exits 0 at once, whatever it is. */
const execOk = () =>
  mockExecFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: (err: null, out: Buffer, errOut: Buffer) => void) => {
    cb(null, Buffer.from(''), Buffer.from(''));
    return { stdin: { on: () => undefined, end: () => undefined } };
  });
const atOnce = { waitSeconds: 0, pollSeconds: 0 };
/** Up to one second of looking again, without sleeping between two looks. */
const soon = { waitSeconds: 1, pollSeconds: 0 };

beforeEach(() => {
  jest.clearAllMocks();
  // mockClear keeps a mockResolvedValueOnce a failed test left over; nothing may leak into the next test.
  ami.mockReset();
  clearDeferredApplies();
  execOk();
});

afterEach(() => {
  jest.useRealTimers();
  clearDeferredApplies();
});

describe('parseActiveChannelCount', () => {
  it('reads the count out of the CLI line, and nothing out of anything else', () => {
    expect(parseActiveChannelCount('0 active channels')).toBe(0);
    expect(parseActiveChannelCount('12 active channels')).toBe(12);
    expect(parseActiveChannelCount('{"Response":"Success","Message":"Command output follows","Output":"3 active channels"}')).toBe(3);
    expect(parseActiveChannelCount('')).toBeNull();
    expect(parseActiveChannelCount('core show channels count')).toBeNull();
    expect(parseActiveChannelCount(null)).toBeNull();
  });
});

describe('activeChannelCount', () => {
  it('asks Asterisk over the AMI Command action, read-only', async () => {
    ami.mockResolvedValue({ response: { Response: 'Success', Output: '4 active channels' }, events: [] });
    expect(await activeChannelCount()).toBe(4);
    expect(ami).toHaveBeenCalledWith('Command', { Command: 'core show channels count' }, 3);
  });

  it('is null when AMI does not answer or says nothing', async () => {
    ami.mockResolvedValue(null);
    expect(await activeChannelCount()).toBeNull();
    ami.mockResolvedValue({ response: null, events: [] });
    expect(await activeChannelCount()).toBeNull();
    ami.mockResolvedValue({ response: { Response: 'Error', Message: 'Permission denied' }, events: [] });
    expect(await activeChannelCount()).toBeNull();
  });
});

describe('waitForQuietLine', () => {
  it('is quiet at once on a counted zero, and says how many were up', async () => {
    ami.mockResolvedValue({ response: { Response: 'Success', Output: '0 active channels' }, events: [] });
    expect(await waitForQuietLine(5, 0)).toEqual({ quiet: true, waitedSeconds: 0, channels: 0 });
    expect(ami).toHaveBeenCalledTimes(1);
  });

  it('is quiet at once when the count cannot be told: nothing was read that could judge the line', async () => {
    ami.mockResolvedValue(null);
    expect(await waitForQuietLine(5, 60)).toEqual({ quiet: true, waitedSeconds: 0, channels: null });
    expect(ami).toHaveBeenCalledTimes(1);
  });

  it('looks again while calls are up, and is quiet once the line is free', async () => {
    ami
      .mockResolvedValueOnce(await count(3))
      .mockResolvedValueOnce(await count(1))
      .mockResolvedValueOnce(await count(0));
    const line = await waitForQuietLine(soon.waitSeconds, soon.pollSeconds);
    expect(line.quiet).toBe(true);
    expect(line.channels).toBe(0);
    expect(ami).toHaveBeenCalledTimes(3);
  });

  it('gives up after the wait with the last count', async () => {
    ami.mockResolvedValue(await count(2));
    const line = await waitForQuietLine(0, 0);
    expect(line.quiet).toBe(false);
    expect(line.channels).toBe(2);
    expect(ami).toHaveBeenCalledTimes(1);
  });
});

describe('reloadAsteriskSipDetail', () => {
  it('applies at once on a free line', async () => {
    ami.mockResolvedValue(await count(0));
    expect(await reloadAsteriskSipDetail(null, atOnce)).toEqual({ ok: true, error: null });
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0][0]).toBe('sudo');
    expect(mockExecFile.mock.calls[0][1]).toEqual(['fwconsole', 'reload']);
    expect(deferredApplyKinds()).toEqual([]);
  });

  it('applies as before when the count cannot be told', async () => {
    ami.mockResolvedValue(null);
    expect(await reloadAsteriskSipDetail(null, atOnce)).toEqual({ ok: true, error: null });
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('waits for calls to end, then applies', async () => {
    ami.mockResolvedValueOnce(await count(2)).mockResolvedValueOnce(await count(0));
    expect(await reloadAsteriskSipDetail(null, soon)).toEqual({ ok: true, error: null });
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('runs nothing while calls are up: the apply is put off and nothing is asked of the user', async () => {
    ami.mockResolvedValue(await count(5));
    const outcome = await reloadAsteriskSipDetail(null, atOnce);
    expect(outcome).toEqual({ ok: false, error: DEFERRED_APPLY_MESSAGE, deferred: true });
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(deferredApplyKinds()).toEqual(['freepbx']);
    expect(applyNotDoneMessage(outcome, 'run this by hand')).toBe(DEFERRED_APPLY_MESSAGE);
    expect(applyNotDoneMessage({ ok: false, error: 'x' }, 'run this by hand')).toBe('run this by hand');
  });
});

describe('the put-off apply', () => {
  it('runs in the background once the line is free, and is then forgotten', async () => {
    jest.useFakeTimers();
    ami.mockResolvedValue(await count(1));
    expect(await reloadAsteriskSipDetail(null, atOnce)).toMatchObject({ deferred: true });
    // Still busy at the first look: nothing runs, and it is still put off.
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(deferredApplyKinds()).toEqual(['freepbx']);
    // The line is free at the next look: the apply runs, once.
    ami.mockResolvedValue(await count(0));
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0][1]).toEqual(['fwconsole', 'reload']);
    expect(deferredApplyKinds()).toEqual([]);
    // And it does not run a second time.
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('never runs on an unknown count, and gives up after the maximum', async () => {
    jest.useFakeTimers();
    ami.mockResolvedValue(await count(1));
    await reloadAsteriskSipDetail(null, atOnce);
    ami.mockResolvedValue(null);
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_MAX_SECONDS * 1000);
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(deferredApplyKinds()).toEqual([]);
  });

  it('is one apply per PBX flavour however many requests were put off', async () => {
    ami.mockResolvedValue(await count(1));
    await reloadAsteriskSipDetail('issabel', atOnce);
    await reloadAsteriskSipDetail('issabel', atOnce);
    expect(deferredApplyKinds()).toEqual(['issabel']);
    await reloadAsteriskSipDetail('freepbx', atOnce);
    expect(deferredApplyKinds()).toEqual(['issabel', 'freepbx']);
  });

  it('a later apply on a free line clears the put-off one of the same flavour', async () => {
    jest.useFakeTimers();
    ami.mockResolvedValue(await count(1));
    await reloadAsteriskSipDetail(null, atOnce);
    expect(deferredApplyKinds()).toEqual(['freepbx']);
    ami.mockResolvedValue(await count(0));
    expect(await reloadAsteriskSipDetail(null, atOnce)).toEqual({ ok: true, error: null });
    expect(deferredApplyKinds()).toEqual([]);
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });
});
