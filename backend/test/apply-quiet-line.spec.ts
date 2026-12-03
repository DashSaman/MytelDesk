/**
 * services/dialplan, the quiet line: no apply of the PBX configuration while calls are up.
 * Measured on the owner's server (2026-12-01): four applies landed in the middle of live calls
 * and reloaded Asterisk under them. An apply now waits for a free line, is put off when the line
 * stays busy, and is run in the background once no call is up -- across a restart of the Desk,
 * since the put-off apply is remembered in the Desk's settings. Two applies never run at once.
 *
 * Nothing here reaches a PBX: AMI, the child process and db-manager are mocked, and
 * test/setup/no-host-commands would fail the spec if the real apply ran.
 */

/** The Desk settings behind the db-manager mock: what remembers a put-off apply across a restart. */
const settings: Record<string, string | null> = {};
jest.mock('../src/db/db-manager', () => ({
  getSetting: jest.fn(async (key: string, fallback: string | null = null) => (key in settings && settings[key] !== null ? settings[key] : fallback)),
  setSetting: jest.fn(async (key: string, value: string | null) => {
    settings[key] = value;
    return true;
  }),
}));
jest.mock('../src/services/sip-push', () => ({ amiAction: jest.fn() }));
const mockExecFile = jest.fn();
jest.mock('child_process', () => ({ execFile: (...a: unknown[]) => mockExecFile(...a) }));

import { getLogger } from '../src/core/logger';
import * as sipPush from '../src/services/sip-push';
import {
  activeChannelCount,
  applyNotDoneMessage,
  clearDeferredApplies,
  DEFERRED_APPLY_MESSAGE,
  DEFERRED_APPLY_MAX_SECONDS,
  DEFERRED_APPLY_POLL_SECONDS,
  deferredApplyKinds,
  deferredApplySetting,
  parseActiveChannelCount,
  reloadAsteriskSipDetail,
  resumeDeferredApplies,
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
/** The dialplan service's warning logger, spied on. */
const warnings = () => jest.spyOn(getLogger('services.dialplan'), 'warning');
/**
 * An apply command that runs until the test ends it: `done` holds, per started apply, what
 * lets it exit 0; `most` is how many were running at the same moment.
 */
function slowApply(): { running: number; most: number; done: Array<() => void> } {
  const state = { running: 0, most: 0, done: [] as Array<() => void> };
  mockExecFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: (err: null, out: Buffer, errOut: Buffer) => void) => {
    state.running += 1;
    state.most = Math.max(state.most, state.running);
    state.done.push(() => {
      state.running -= 1;
      cb(null, Buffer.from(''), Buffer.from(''));
    });
    return { stdin: { on: () => undefined, end: () => undefined } };
  });
  return state;
}
const atOnce = { waitSeconds: 0, pollSeconds: 0 };
/** Up to one second of looking again, without sleeping between two looks. */
const soon = { waitSeconds: 1, pollSeconds: 0 };

beforeEach(() => {
  jest.clearAllMocks();
  // mockClear keeps a mockResolvedValueOnce a failed test left over; nothing may leak into the next test.
  ami.mockReset();
  clearDeferredApplies();
  for (const key of Object.keys(settings)) delete settings[key];
  execOk();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  delete process.env.OPDESK_SHADOW;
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
    const line = await waitForQuietLine(5, 0);
    expect(line).toMatchObject({ quiet: true, channels: 0 });
    expect(line.waitedSeconds).toBeLessThan(1); // no look again, whatever the clock ticked meanwhile
    expect(ami).toHaveBeenCalledTimes(1);
  });

  it('is quiet at once when the count cannot be told: nothing was read that could judge the line', async () => {
    const warning = warnings();
    ami.mockResolvedValue(null);
    const line = await waitForQuietLine(5, 60);
    expect(line).toMatchObject({ quiet: true, channels: null });
    expect(line.waitedSeconds).toBeLessThan(1);
    expect(ami).toHaveBeenCalledTimes(1);
    // Not silently: one warning line says the apply is not held back by a Manager interface that did not answer.
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning.mock.calls[0][0]).toBe(
      'The number of active channels could not be read, so the line counts as free and the configuration is applied now',
    );
  });

  it('says nothing when the count was read, free or not', async () => {
    const warning = warnings();
    ami.mockResolvedValueOnce(await count(0)).mockResolvedValueOnce(await count(2));
    await waitForQuietLine(0, 0);
    expect(warning).not.toHaveBeenCalled();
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
    const warning = warnings();
    ami.mockResolvedValue(null);
    expect(await reloadAsteriskSipDetail(null, atOnce)).toEqual({ ok: true, error: null });
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledTimes(1);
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
    const putOffAt = Date.now();
    ami.mockResolvedValue(await count(1));
    expect(await reloadAsteriskSipDetail(null, atOnce)).toMatchObject({ deferred: true });
    // Still busy at the first look: nothing runs, and it is still put off.
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(deferredApplyKinds()).toEqual(['freepbx']);
    // While it waits the Desk's settings remember it, with the time it was put off.
    expect(settings[deferredApplySetting('freepbx')]).toBe(String(putOffAt));
    // The line is free at the next look: the apply runs, once.
    ami.mockResolvedValue(await count(0));
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0][1]).toEqual(['fwconsole', 'reload']);
    expect(deferredApplyKinds()).toEqual([]);
    // It ran: the setting is gone too, so a restart does not apply it twice.
    expect(settings[deferredApplySetting('freepbx')]).toBeNull();
    // And it does not run a second time.
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });

  it('one per PBX flavour in the settings: the flavour that was not put off has no setting', async () => {
    ami.mockResolvedValue(await count(1));
    await reloadAsteriskSipDetail('issabel', atOnce);
    expect(settings[deferredApplySetting('issabel')]).toMatch(/^\d+$/);
    expect(settings[deferredApplySetting('freepbx')]).toBeUndefined();
    // A request's apply that ran settles it, setting included.
    ami.mockResolvedValue(await count(0));
    expect(await reloadAsteriskSipDetail('issabel', atOnce)).toEqual({ ok: true, error: null });
    expect(deferredApplyKinds()).toEqual([]);
    expect(settings[deferredApplySetting('issabel')]).toBeNull();
  });

  it('a failed background apply stays put off, and remembered', async () => {
    jest.useFakeTimers();
    ami.mockResolvedValue(await count(1));
    await reloadAsteriskSipDetail(null, atOnce);
    mockExecFile.mockImplementation((_file: string, _args: string[], _opts: unknown, cb: (err: { code: number }, out: Buffer, errOut: Buffer) => void) => {
      cb({ code: 1 }, Buffer.from(''), Buffer.from('apply failed'));
      return { stdin: { on: () => undefined, end: () => undefined } };
    });
    ami.mockResolvedValue(await count(0));
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(deferredApplyKinds()).toEqual(['freepbx']);
    expect(settings[deferredApplySetting('freepbx')]).toMatch(/^\d+$/);
  });

  it('never runs on an unknown count, and gives up after the maximum', async () => {
    jest.useFakeTimers();
    ami.mockResolvedValue(await count(1));
    await reloadAsteriskSipDetail(null, atOnce);
    expect(settings[deferredApplySetting('freepbx')]).toMatch(/^\d+$/);
    ami.mockResolvedValue(null);
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_MAX_SECONDS * 1000);
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(deferredApplyKinds()).toEqual([]);
    expect(settings[deferredApplySetting('freepbx')]).toBeNull(); // given up, like the Desk that put it off would have
  });

  it('the maximum is a whole day', () => {
    expect(DEFERRED_APPLY_MAX_SECONDS).toBe(24 * 60 * 60);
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
    expect(settings[deferredApplySetting('freepbx')]).toMatch(/^\d+$/);
    ami.mockResolvedValue(await count(0));
    expect(await reloadAsteriskSipDetail(null, atOnce)).toEqual({ ok: true, error: null });
    expect(deferredApplyKinds()).toEqual([]);
    expect(settings[deferredApplySetting('freepbx')]).toBeNull();
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
  });
});

describe('a put-off apply across a restart of the Desk', () => {
  it('one the Desk before the restart left in the settings is scheduled again, from when it was put off, and runs on a free line', async () => {
    jest.useFakeTimers();
    // The Desk was stopped ten minutes after the apply was put off; the change is still saved.
    settings[deferredApplySetting('freepbx')] = String(Date.now() - 600_000);
    await resumeDeferredApplies();
    expect(deferredApplyKinds()).toEqual(['freepbx']);
    expect(mockExecFile).not.toHaveBeenCalled(); // the line is looked at first, as for any put-off apply
    ami.mockResolvedValue(await count(0));
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0][1]).toEqual(['fwconsole', 'reload']);
    expect(deferredApplyKinds()).toEqual([]);
    expect(settings[deferredApplySetting('freepbx')]).toBeNull();
  });

  it('keeps the window it had: one put off longer ago than the maximum is given up at its first look', async () => {
    jest.useFakeTimers();
    settings[deferredApplySetting('freepbx')] = String(Date.now() - DEFERRED_APPLY_MAX_SECONDS * 1000);
    await resumeDeferredApplies();
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(deferredApplyKinds()).toEqual([]);
    expect(settings[deferredApplySetting('freepbx')]).toBeNull();
  });

  it('a setting that names no time is forgotten, and without a setting nothing is scheduled', async () => {
    await resumeDeferredApplies();
    expect(deferredApplyKinds()).toEqual([]);
    expect(mockExecFile).not.toHaveBeenCalled();
    for (const junk of ['soon', '', '-5']) {
      settings[deferredApplySetting('issabel')] = junk;
      await resumeDeferredApplies();
      expect(deferredApplyKinds()).toEqual([]);
      expect(settings[deferredApplySetting('issabel')]).toBeNull();
    }
  });

  it('nothing in shadow mode: that instance never applies anything, and the setting stays for the live one', async () => {
    const putOffAt = String(Date.now());
    settings[deferredApplySetting('issabel')] = putOffAt;
    process.env.OPDESK_SHADOW = '1';
    await resumeDeferredApplies();
    expect(deferredApplyKinds()).toEqual([]);
    expect(settings[deferredApplySetting('issabel')]).toBe(putOffAt);
    expect(mockExecFile).not.toHaveBeenCalled();
  });
});

describe('applies never overlap', () => {
  it('two requests that find the line free run the apply one after the other, never at once', async () => {
    ami.mockResolvedValue(await count(0));
    const apply = slowApply();
    const first = reloadAsteriskSipDetail(null, atOnce);
    const second = reloadAsteriskSipDetail(null, atOnce);
    await new Promise((resolve) => setImmediate(resolve));
    // The second apply waits for the first: the command was started once, and one is running.
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(apply.most).toBe(1);
    apply.done[0]();
    await first;
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect(apply.most).toBe(1);
    apply.done[1]();
    expect(await second).toEqual({ ok: true, error: null });
    expect(apply.most).toBe(1);
  });

  it('a request that finds the line free while the put-off apply runs waits for it', async () => {
    jest.useFakeTimers();
    ami.mockResolvedValue(await count(1));
    await reloadAsteriskSipDetail(null, atOnce);
    const apply = slowApply();
    ami.mockResolvedValue(await count(0));
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000); // the put-off apply starts
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    // A request finds the line free: its apply is called, and waits.
    const request = reloadAsteriskSipDetail(null, atOnce);
    await jest.advanceTimersByTimeAsync(0);
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(apply.most).toBe(1);
    apply.done[0]();
    await jest.advanceTimersByTimeAsync(0);
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    apply.done[1]();
    expect(await request).toEqual({ ok: true, error: null });
    expect(apply.most).toBe(1);
    // The put-off apply ran: nothing is put off any more.
    expect(deferredApplyKinds()).toEqual([]);
  });

  it('a change put off while the put-off apply runs is kept: that apply began before it was saved', async () => {
    jest.useFakeTimers();
    ami.mockResolvedValue(await count(1));
    await reloadAsteriskSipDetail(null, atOnce);
    const apply = slowApply();
    ami.mockResolvedValue(await count(0));
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000); // the put-off apply starts
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    // A change is saved now, and finds the line busy: put off -- while that apply runs.
    ami.mockResolvedValue(await count(2));
    expect(await reloadAsteriskSipDetail(null, atOnce)).toMatchObject({ deferred: true });
    apply.done[0](); // the first apply ends well, without that change in what it applied
    await jest.advanceTimersByTimeAsync(0);
    expect(deferredApplyKinds()).toEqual(['freepbx']);
    expect(settings[deferredApplySetting('freepbx')]).toMatch(/^\d+$/);
    // The next free line applies that change too, and only then is it forgotten.
    ami.mockResolvedValue(await count(0));
    await jest.advanceTimersByTimeAsync(DEFERRED_APPLY_POLL_SECONDS * 1000);
    expect(mockExecFile).toHaveBeenCalledTimes(2);
    expect(apply.most).toBe(1);
    apply.done[1]();
    await jest.advanceTimersByTimeAsync(0);
    expect(deferredApplyKinds()).toEqual([]);
    expect(settings[deferredApplySetting('freepbx')]).toBeNull();
  });
});
