/**
 * services/webrtc-zombie-guard: the pure decision table, and the wired path (a ContactStatus
 * event, the grace period, the endpoint read, the channel list, Hangup, the log line and the
 * audit row) over a mocked sip-push, a fake call monitor on the mocked runtime and a mocked
 * db-manager. No AMI, no database, no host command.
 *
 * The DTLS check is the real readinessFromLiveDetail of webrtc-readiness; ensureExtensionWebrtc
 * plays no part, so its database and reload dependencies are never called by this spec.
 *
 * Time is under the tests' control: it advances only through jest.advanceTimersByTimeAsync,
 * which also lets the promise chains of the AMI mocks settle.
 */

// Declared before the mocks: the factories close over these (the way sip-push.spec builds its runtime).
const monitorFake = { sendActionWithEvents: jest.fn(), sendAsync: jest.fn() };
const runtimeMock: { monitor: unknown } = { monitor: monitorFake };

jest.mock('../src/db/db-manager', () => ({
  getAllUsers: jest.fn(),
  insertAuditLog: jest.fn(async () => true),
}));
jest.mock('../src/services/sip-push', () => ({
  liveEndpointDetail: jest.fn(),
  endpointContacts: jest.fn(),
  setContactStatusListener: jest.fn(),
}));
// core/audit, which the guard loads for its audit row, imports principalOf.
jest.mock('../src/core/security', () => ({ principalOf: () => null }));
jest.mock('../src/core/runtime', () => ({ runtime: runtimeMock }));

import { getLogger, setLogLevel } from '../src/core/logger';
import * as dbm from '../src/db/db-manager';
import { endpointContacts, liveEndpointDetail, setContactStatusListener } from '../src/services/sip-push';
import * as guard from '../src/services/webrtc-zombie-guard';

const mocked = (fn: unknown) => fn as jest.Mock;

// ---------------------------------------------------------------------------
// Fixtures: the values verified live on Asterisk 20.12.0 (Issabel 5)
// ---------------------------------------------------------------------------

/** A WebRTC endpoint as the EndpointDetail of PJSIPShowEndpoint answers it: DTLS-SRTP over ICE, rtcp-mux. */
const DTLS_DETAIL: Record<string, string> = {
  ObjectName: '2',
  MediaEncryption: 'dtls',
  IceSupport: 'true',
  UseAvpf: 'true',
  RtcpMux: 'true',
  DtlsAutoGenerateCert: 'Yes',
  Allow: '(ulaw|alaw)',
};
/** A plain endpoint: the profile of a desk phone. */
const PLAIN_DETAIL: Record<string, string> = {
  ObjectName: '2',
  MediaEncryption: 'no',
  IceSupport: 'false',
  UseAvpf: 'false',
  RtcpMux: 'false',
  Transport: 'transport-udp',
  Allow: '(ulaw|alaw|gsm)',
};
/** The registered WebSocket contact of a SIP.js browser. */
const WS_CONTACT = {
  id: 'jesd58h7@127.0.0.1',
  uri: 'sip:jesd58h7@127.0.0.1:39480;transport=ws;x-ast-orig-host=6as8g8oscmdr.invalid:0',
  user_agent: 'SIP.js/0.21.1',
  expires: 300,
};
/** The call a closed tab left behind. */
const ZOMBIE_ROW = { Event: 'CoreShowChannel', Channel: 'PJSIP/2-00000000', State: 'Up', Uniqueid: '1770000000.1' };
/** AMI's answer to a Hangup that was accepted. */
const HANGUP_OK = 'Response: Success\r\nActionID: x\r\nMessage: Channel Hungup\r\n\r\n';
/** What the gateway's AMI client delivers when the browser's contact is removed. */
const REMOVED = { Event: 'ContactStatus', ContactStatus: 'Removed', AOR: '2', URI: WS_CONTACT.uri, EndpointName: '2' };

/** The grace period in milliseconds, read from the module (never a second number to keep in step). */
const GRACE = guard.ZOMBIE_GRACE_SECONDS * 1000;
/** One CoreShowChannel row. */
const row = (Channel: string, state: Partial<guard.ChannelRow> = {}): guard.ChannelRow => ({ Channel, ...state });

type Listener = (ev: Record<string, unknown>) => void;

/** The listener the guard registered with the gateway. */
function registeredListener(): Listener {
  const calls = mocked(setContactStatusListener).mock.calls;
  const last = calls[calls.length - 1];
  if (!last || typeof last[0] !== 'function') throw new Error('the guard registered no listener');
  return last[0] as Listener;
}

/** A log method of the guard, spied on: it counts the lines whatever LOG_LEVEL is. */
function spyLog(level: 'info' | 'error'): jest.SpyInstance {
  return jest.spyOn(getLogger('services.webrtc_zombie_guard'), level);
}

/** Let the promise chains of the AMI mocks run to their end (no timer is involved). */
async function settle(): Promise<void> {
  for (let i = 0; i < 25; i++) await Promise.resolve();
}

const savedShadow = process.env.OPDESK_SHADOW;

beforeAll(() => {
  setLogLevel('CRITICAL');
});

afterAll(() => {
  if (savedShadow === undefined) delete process.env.OPDESK_SHADOW;
  else process.env.OPDESK_SHADOW = savedShadow;
});

beforeEach(() => {
  jest.useFakeTimers();
  // The reset itself unregisters the listener, so the call records are cleared after it.
  guard.resetZombieGuardForTests();
  jest.clearAllMocks();
  delete process.env.OPDESK_SHADOW;
  runtimeMock.monitor = monitorFake;
  // The starting point of the wired paths: a WebRTC endpoint without a contact, nothing on the line.
  mocked(liveEndpointDetail).mockResolvedValue({ ...DTLS_DETAIL });
  mocked(endpointContacts).mockResolvedValue([]);
  mocked(dbm.insertAuditLog).mockResolvedValue(true);
  monitorFake.sendActionWithEvents.mockResolvedValue([]);
  monitorFake.sendAsync.mockResolvedValue(HANGUP_OK);
});

afterEach(() => {
  // While the fake clock is still in place, so the timers it holds are the ones cleared.
  guard.resetZombieGuardForTests();
  jest.useRealTimers();
  delete process.env.OPDESK_SHADOW;
  jest.restoreAllMocks();
});

/** Nothing was written to Asterisk, and nothing was audited. */
function expectNothingHungUp(): void {
  expect(monitorFake.sendAsync).not.toHaveBeenCalled();
  expect(dbm.insertAuditLog).not.toHaveBeenCalled();
}

/** The channel list was not even read; nothing was written to Asterisk; nothing was audited. */
function expectNothingTouched(): void {
  expect(monitorFake.sendActionWithEvents).not.toHaveBeenCalled();
  expectNothingHungUp();
}

// ---------------------------------------------------------------------------

describe('zombieChannels', () => {
  test('never for an endpoint that is not DTLS-only, or whose live state could not be read', () => {
    expect(guard.isDtlsEndpoint(DTLS_DETAIL)).toBe(true);
    expect(guard.isDtlsEndpoint(PLAIN_DETAIL)).toBe(false);
    expect(guard.isDtlsEndpoint(null)).toBe(false);
    expect(guard.zombieChannels('2', PLAIN_DETAIL, [], [row('PJSIP/2-00000000', { State: 'Up' })])).toEqual([]);
    expect(guard.zombieChannels('2', null, [], [row('PJSIP/2-00000000', { State: 'Up' })])).toEqual([]);
  });

  test('never while a contact is registered, and never when the contacts are unknown', () => {
    const zombie = row('PJSIP/2-00000000', { State: 'Up' });
    expect(guard.zombieChannels('2', DTLS_DETAIL, [WS_CONTACT], [zombie])).toEqual([]);
    expect(guard.zombieChannels('2', DTLS_DETAIL, null, [zombie])).toEqual([]);
  });

  test("never another endpoint's channel, even when it is up", () => {
    const others = [row('PJSIP/21-00000001', { State: 'Up' }), row('PJSIP/100-00000002', { State: 'Up' })];
    expect(guard.zombieChannels('2', DTLS_DETAIL, [], others)).toEqual([]);
    // ... and the channels of extension 2 are not those of 21 or 200 either way round.
    expect(guard.zombieChannels('21', DTLS_DETAIL, [], [row('PJSIP/2-00000000', { State: 'Up' })])).toEqual([]);
  });

  test('zero contacts: a channel of the endpoint that is Ring, Ringing or Up, whatever the case', () => {
    const hang = (state: string) => guard.zombieChannels('2', DTLS_DETAIL, [], [row('PJSIP/2-00000000', { State: state })]);
    expect(hang('Up')).toEqual(['PJSIP/2-00000000']);
    expect(hang('Ringing')).toEqual(['PJSIP/2-00000000']);
    expect(hang('Ring')).toEqual(['PJSIP/2-00000000']);
    expect(hang('UP')).toEqual(['PJSIP/2-00000000']);
    expect(hang('ringing')).toEqual(['PJSIP/2-00000000']);
  });

  test("CoreShowChannel's own shape (no State header): ChannelState 4, 5 and 6 are live", () => {
    const hang = (ChannelState: string) => guard.zombieChannels('2', DTLS_DETAIL, [], [row('PJSIP/2-00000000', { ChannelState })]);
    expect(hang('4')).toEqual(['PJSIP/2-00000000']);
    expect(hang('5')).toEqual(['PJSIP/2-00000000']);
    expect(hang('6')).toEqual(['PJSIP/2-00000000']);
  });

  test('never Down, Busy or Dialing, and never ChannelState 0 or 3', () => {
    for (const State of ['Down', 'Busy', 'Dialing']) {
      expect(guard.zombieChannels('2', DTLS_DETAIL, [], [row('PJSIP/2-00000000', { State })])).toEqual([]);
    }
    for (const ChannelState of ['0', '3']) {
      expect(guard.zombieChannels('2', DTLS_DETAIL, [], [row('PJSIP/2-00000000', { ChannelState })])).toEqual([]);
    }
  });

  test('a channel without a name is skipped; the same name listed twice is answered once', () => {
    const zombie = row('PJSIP/2-00000000', { State: 'Up' });
    expect(guard.zombieChannels('2', DTLS_DETAIL, [], [row('', { State: 'Up' }), { State: 'Up' } as guard.ChannelRow])).toEqual([]);
    expect(guard.zombieChannels('2', DTLS_DETAIL, [], [zombie, { ...zombie }, zombie])).toEqual(['PJSIP/2-00000000']);
  });

  test('the browser sidecar of plan 05-03 (AOR 2w) matches exactly its own channels', () => {
    expect(guard.zombieChannels('2w', DTLS_DETAIL, [], [row('PJSIP/2w-0000001e', { ChannelState: '6' })])).toEqual(['PJSIP/2w-0000001e']);
    expect(guard.zombieChannels('2w', DTLS_DETAIL, [], [row('PJSIP/2-00000000', { State: 'Up' })])).toEqual([]);
    expect(guard.zombieChannels('2', DTLS_DETAIL, [], [row('PJSIP/2w-0000001e', { State: 'Up' })])).toEqual([]);
  });
});

describe('zombie guard', () => {
  test('a Removed contact ends its call after the grace period', async () => {
    runtimeMock.monitor = monitorFake;
    guard.startZombieGuard();
    expect(setContactStatusListener).toHaveBeenCalledWith(expect.any(Function));
    monitorFake.sendActionWithEvents.mockResolvedValue([{ ...ZOMBIE_ROW }]);
    const info = spyLog('info'); // after the start line: only the hang-up is counted

    registeredListener()({ ...REMOVED });
    await jest.advanceTimersByTimeAsync(GRACE - 1);
    expect(liveEndpointDetail).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(liveEndpointDetail).toHaveBeenCalledTimes(1);
    expect(liveEndpointDetail).toHaveBeenCalledWith('2');
    expect(endpointContacts).toHaveBeenCalledTimes(1);
    expect(endpointContacts).toHaveBeenCalledWith('2');
    expect(monitorFake.sendActionWithEvents).toHaveBeenCalledTimes(1);
    expect(monitorFake.sendActionWithEvents).toHaveBeenCalledWith('CoreShowChannels', null, 'CoreShowChannelsComplete');
    expect(monitorFake.sendAsync).toHaveBeenCalledTimes(1);
    expect(monitorFake.sendAsync).toHaveBeenCalledWith('Hangup', { Channel: 'PJSIP/2-00000000' });

    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    expect(dbm.insertAuditLog).toHaveBeenCalledWith('update', 'extension', expect.objectContaining({ entityId: '2' }));
    const audit = mocked(dbm.insertAuditLog).mock.calls[0][2];
    expect(audit.summary).toMatch(/^zombie guard: hung up /);
    expect(JSON.parse(audit.detail)).toEqual({
      guard: 'zombie guard',
      extension: '2',
      channel: 'PJSIP/2-00000000',
      uniqueid: '1770000000.1',
    });

    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][0]).toContain('zombie guard: hung up %s on extension %s');
  });

  test('the channel list as Asterisk 20 sends it: ChannelState 6 and no State header', async () => {
    guard.startZombieGuard();
    // The headers of a real CoreShowChannel row: the state is a number plus its description.
    monitorFake.sendActionWithEvents.mockResolvedValue([
      {
        Event: 'CoreShowChannel',
        Channel: 'PJSIP/2-00000000',
        ChannelState: '6',
        ChannelStateDesc: 'Up',
        Application: 'Echo',
        Uniqueid: '1770000000.1',
      },
    ]);
    registeredListener()({ ...REMOVED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(monitorFake.sendAsync).toHaveBeenCalledWith('Hangup', { Channel: 'PJSIP/2-00000000' });
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
  });

  test('only CoreShowChannel rows count: the response and the completion event are not channels', async () => {
    guard.startZombieGuard();
    monitorFake.sendActionWithEvents.mockResolvedValue([
      { Event: '', Response: 'Success', ActionID: '1', EventList: 'start', Channel: '' },
      { ...ZOMBIE_ROW },
      { Event: 'CoreShowChannelsComplete', EventList: 'Complete', ActionID: '1' },
    ]);
    registeredListener()({ ...REMOVED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(monitorFake.sendAsync).toHaveBeenCalledTimes(1);
    expect(monitorFake.sendAsync).toHaveBeenCalledWith('Hangup', { Channel: 'PJSIP/2-00000000' });
  });

  test('an event during the grace period does not schedule a second check', async () => {
    guard.startZombieGuard();
    const listener = registeredListener();
    listener({ ...REMOVED });
    listener({ ...REMOVED, ContactStatus: 'Created' }); // AOR 2 again, inside the grace period
    listener({ ...REMOVED, AOR: '5', EndpointName: '5' });

    await jest.advanceTimersByTimeAsync(GRACE);
    expect(mocked(liveEndpointDetail).mock.calls.map((call) => call[0])).toEqual(['2', '5']);
    // One check each: the channel list too was read once per AOR, and the line was empty.
    expect(monitorFake.sendActionWithEvents).toHaveBeenCalledTimes(2);
    expectNothingHungUp();

    // The timers are gone: the next event of AOR 2 schedules a fresh check.
    listener({ ...REMOVED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(liveEndpointDetail).toHaveBeenCalledTimes(3);
  });

  test('an event without an AOR is ignored', async () => {
    guard.startZombieGuard();
    registeredListener()({ Event: 'ContactStatus', ContactStatus: 'Removed', URI: WS_CONTACT.uri });
    registeredListener()({ Event: 'ContactStatus', ContactStatus: 'Removed', AOR: '  ', EndpointName: '' });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(liveEndpointDetail).not.toHaveBeenCalled();
  });

  test('a browser that came back is left alone', async () => {
    mocked(endpointContacts).mockResolvedValue([WS_CONTACT]);
    guard.startZombieGuard();
    registeredListener()({ ...REMOVED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(endpointContacts).toHaveBeenCalledTimes(1);
    expectNothingTouched();
  });

  test('a plain endpoint is never touched', async () => {
    mocked(liveEndpointDetail).mockResolvedValue({ ...PLAIN_DETAIL });
    guard.startZombieGuard();
    registeredListener()({ ...REMOVED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(liveEndpointDetail).toHaveBeenCalledTimes(1);
    expect(endpointContacts).not.toHaveBeenCalled();
    expectNothingTouched();
  });

  test('an endpoint whose live state could not be read is never touched', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(null);
    guard.startZombieGuard();
    registeredListener()({ ...REMOVED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(endpointContacts).not.toHaveBeenCalled();
    expectNothingTouched();
  });

  test('without a monitor the guard does not start', async () => {
    runtimeMock.monitor = null;
    try {
      guard.startZombieGuard();
      expect(setContactStatusListener).not.toHaveBeenCalled();
      guard.onContactStatus({ ...REMOVED });
      await jest.advanceTimersByTimeAsync(GRACE);
      expect(liveEndpointDetail).not.toHaveBeenCalled();
      expectNothingTouched();
    } finally {
      runtimeMock.monitor = monitorFake;
    }
  });

  test('a shadow instance never hangs up', async () => {
    guard.startZombieGuard(); // running, so it is the shadow rule and not "not running" that answers
    process.env.OPDESK_SHADOW = '1';
    try {
      expect(await guard.checkExtensionZombies('2')).toEqual([]);
    } finally {
      delete process.env.OPDESK_SHADOW;
    }
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expect(endpointContacts).not.toHaveBeenCalled();
    expectNothingTouched();
  });

  test('a stopped guard never hangs up', async () => {
    guard.startZombieGuard();
    guard.stopZombieGuard();
    expect(await guard.checkExtensionZombies('2')).toEqual([]);
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expectNothingTouched();
  });

  test('stop clears the timers and the listener', async () => {
    guard.startZombieGuard();
    const listener = registeredListener();
    listener({ ...REMOVED }); // a check is pending
    guard.stopZombieGuard();
    guard.stopZombieGuard(); // twice is harmless
    expect(setContactStatusListener).toHaveBeenLastCalledWith(null);

    listener({ ...REMOVED }); // the listener the gateway held: the guard is not running
    guard.onContactStatus({ ...REMOVED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expectNothingTouched();
  });
});
