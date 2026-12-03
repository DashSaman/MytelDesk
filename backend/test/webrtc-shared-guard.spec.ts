/**
 * services/webrtc-shared-guard: the shared-extension repair without a browser -- the event
 * trigger, the grace period, the sweep and the one-check rule -- over the REAL readiness
 * module (its database, reload, AMI and sidecar dependencies mocked), so that a check is
 * followed to the write it makes. The zombie guard's helper is the real one.
 *
 * The PBX is a small fake that the repair changes: the apply makes Asterisk show the plain
 * profile, the sidecar step adds the companion to the Desk's block. No AMI, no database, no
 * host command, no file. The sidecar secret of the fixture is no password of any kind.
 *
 * Issabel's SIP transports file is the one read that is mocked at fs (the readiness module
 * reads it through fs.readFileSync, and gets its own copy of the fs namespace): that one path
 * answers the text a test sets -- missing unless a test sets one -- and every other read is real.
 *
 * Time is under the tests' control: it advances only through jest.advanceTimersByTimeAsync,
 * which also lets the promise chains of the mocks settle.
 *
 * The last block is the lifespan wiring: the real core/lifespan starts and stops both guards
 * behind one ContactStatus listener, every other subsystem it boots mocked away.
 */

/** The Desk settings the guard and the readiness module read (db-manager getSetting). */
const settings: Record<string, string> = {};
const monitorFake = { sendActionWithEvents: jest.fn(), sendAsync: jest.fn() };
const runtimeMock: { monitor: unknown } = { monitor: monitorFake };

jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  const read = actual.readFileSync as unknown as (file: unknown, options?: unknown) => string | Buffer;
  return { ...actual, readFileSync: jest.fn((file: unknown, options?: unknown) => read(file, options)) };
});
jest.mock('../src/db/db-manager', () => ({
  getSetting: jest.fn(),
  getAllUsers: jest.fn(),
  insertAuditLog: jest.fn(),
  writeExtensionWebrtc: jest.fn(),
  setUsersWebrtcFlag: jest.fn(),
  getExtensionSipProfile: jest.fn(),
  getPbxDefaultCodecs: jest.fn(),
  getExtensionDialContext: jest.fn(),
  getExtensionsWithWebrtcFromUsers: jest.fn(),
  ISSABEL_DTLS_CERTIFICATE: '/etc/asterisk/keys/asterisk.pem',
}));
jest.mock('../src/services/sip-push', () => ({
  liveEndpointDetail: jest.fn(),
  endpointContacts: jest.fn(),
  setContactStatusListener: jest.fn(),
  start: jest.fn(),
  stop: jest.fn(),
  amiAction: jest.fn(),
}));
// The sidecar step answers at once: no file, no astdb.
jest.mock('../src/services/webrtc-sidecar', () => ({
  listSidecars: jest.fn(),
  provisionSidecar: jest.fn(),
  removeSidecar: jest.fn(),
  pjsipReload: jest.fn(),
  setSidecarCodecs: jest.fn(),
  sidecarName: jest.fn((ext: string) => `${ext}w`),
  assertSidecarAstdb: jest.fn(),
}));
jest.mock('../src/services/dialplan', () => ({
  reloadAsteriskSipDetail: jest.fn(),
  resumeDeferredApplies: jest.fn(),
  pbxApplyCommand: jest.fn(() => 'amportal a r'),
  enableMobileWake: jest.fn(),
  enableQos: jest.fn(),
  enableRecording: jest.fn(),
  recordingHookConflicts: jest.fn(),
}));
// core/audit, which the readiness module loads for its audit row, imports principalOf.
jest.mock('../src/core/security', () => ({ principalOf: () => null }));
jest.mock('../src/core/runtime', () => ({ runtime: runtimeMock }));
// Everything else core/lifespan boots.
jest.mock('../src/db/migrate', () => ({ migrate: jest.fn() }));
jest.mock('../src/db/pool', () => ({ closePools: jest.fn() }));
jest.mock('../src/api/routes/ws', () => ({ closeWebSockets: jest.fn() }));
jest.mock('../src/api/routes/push.controller', () => ({ mobileWakeSettings: jest.fn(async () => null) }));
jest.mock('../src/integrations/crm-lookup', () => ({ closeCrmRuntime: jest.fn(), initCrmRuntime: jest.fn() }));
jest.mock('../src/integrations/crm', () => ({ loadCrmSyncConfig: jest.fn(async () => ({})) }));
jest.mock('../src/integrations/push-service', () => ({ reloadConfig: jest.fn(), close: jest.fn() }));
jest.mock('../src/services/call-log', () => ({ setContactNameResolver: jest.fn() }));
jest.mock('../src/services/realtime', () => ({ startRealtime: jest.fn(), stopRealtime: jest.fn() }));
jest.mock('../src/services/vad-runner', () => ({ stopVadWorker: jest.fn() }));
jest.mock('../src/core/system-logs', () => ({ sipTracer: { stop: jest.fn() } }));

import * as fs from 'fs';
import { getLogger, setLogLevel } from '../src/core/logger';
import * as lifespan from '../src/core/lifespan';
import * as dbm from '../src/db/db-manager';
import { reloadAsteriskSipDetail, resumeDeferredApplies } from '../src/services/dialplan';
import * as sipPush from '../src/services/sip-push';
import { endpointContacts, liveEndpointDetail, setContactStatusListener } from '../src/services/sip-push';
import * as readiness from '../src/services/webrtc-readiness';
import * as guard from '../src/services/webrtc-shared-guard';
import { listSidecars, provisionSidecar } from '../src/services/webrtc-sidecar';
import * as zombieGuard from '../src/services/webrtc-zombie-guard';

const mocked = (fn: unknown) => fn as jest.Mock;
/** The real fs.readFileSync, for every file but the transports file. */
const realReadFileSync: (...args: unknown[]) => unknown = jest.requireActual('fs').readFileSync;

// ---------------------------------------------------------------------------
// Fixtures: the values verified live on Asterisk 20.12.0 (Issabel 5)
// ---------------------------------------------------------------------------

/** A WebRTC endpoint as Asterisk loads it from the panel's `webrtc=yes`, or from a tier-1 run. */
const READY_DETAIL: Record<string, string> = {
  ObjectName: '2',
  MediaEncryption: 'dtls',
  IceSupport: 'true',
  UseAvpf: 'true',
  RtcpMux: 'true',
  DtlsCertFile: '',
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
  DtlsCertFile: '',
  DtlsAutoGenerateCert: 'No',
  Transport: 'transport-udp',
  Allow: '(ulaw|alaw|gsm)',
};
/**
 * WebRTC media pinned to Issabel's UDP transport: what the live test of 2026-12-02 found on
 * extension 6002. The browser registered over the WebSocket; Asterisk answered every inbound
 * call with CONGESTION, since it cannot send to a WebSocket contact through a UDP transport.
 */
const PINNED_DETAIL: Record<string, string> = { ...READY_DETAIL, Transport: 'transport-udp' };
/** Issabel's SIP transports file: the browser phone registers over the last two. */
const ISSABEL_TRANSPORTS =
  '[transport-udp]\ntype=transport\nprotocol=udp\nbind=0.0.0.0\n[transport-ws]\nprotocol=ws\nbind=0.0.0.0\n[transport-wss]\nprotocol=wss\nbind=0.0.0.0\n';
/** Issabel's SIP transports file as a test sets it: its text, or missing (null). */
let transportsFile: string | null = null;
/** A desk phone registered on the extension, and a browser. */
const DESK_CONTACT = { id: '2@10.0.0.9', uri: 'sip:2@10.0.0.9:5060;transport=udp', user_agent: 'Yealink T42S 66.84.0.25', expires: 600 };
const WS_CONTACT = {
  id: 'jesd58h7@127.0.0.1',
  uri: 'sip:jesd58h7@127.0.0.1:39480;transport=ws;x-ast-orig-host=6as8g8oscmdr.invalid:0',
  user_agent: 'SIP.js/0.21.1',
  expires: 300,
};
/** What the gateway's AMI client delivers when a desk phone registers. */
const REGISTERED = { Event: 'ContactStatus', ContactStatus: 'Created', AOR: '2', EndpointName: '2', URI: DESK_CONTACT.uri };
/** What it delivers when the browser's contact is removed (the zombie guard's case). */
const REMOVED = { Event: 'ContactStatus', ContactStatus: 'Removed', AOR: '2', URI: WS_CONTACT.uri, EndpointName: '2' };
/** The call a closed tab left behind (the zombie guard's case). */
const ZOMBIE_ROW = { Event: 'CoreShowChannel', Channel: 'PJSIP/2-00000000', State: 'Up', Uniqueid: '1770000000.1' };
/** AMI's answer to a Hangup that was accepted. */
const HANGUP_OK = 'Response: Success\r\nActionID: x\r\nMessage: Channel Hungup\r\n\r\n';
/** The companion endpoint's secret in the fixture: obviously not a password. */
const FIXTURE_SECRET = 'fixture-sidecar-secret-000000000000';
/** The Desk users as getAllUsers answers them: two on extension 2 (one padded), an inactive one, one without an extension. */
const USERS = [
  { id: 1, username: 'admin', extension: '2', is_active: 1 },
  { id: 2, username: 'agent2', extension: ' 2 ', is_active: 1 },
  { id: 3, username: 'gone', extension: '3', is_active: 0 },
  { id: 4, username: 'noext', extension: null, is_active: 1 },
  { id: 5, username: 'agent6002', extension: 6002, is_active: 1 },
];

/** The grace period and the sweep interval in milliseconds, read from the module (never a second number to keep in step). */
const GRACE = guard.SHARED_GRACE_SECONDS * 1000;
const SWEEP = guard.SHARED_SWEEP_SECONDS * 1000;
/** The longer of the two guards' grace periods, for the lifespan wiring. */
const BOTH_GRACE = Math.max(GRACE, zombieGuard.ZOMBIE_GRACE_SECONDS * 1000);

type Listener = (ev: Record<string, unknown>) => void;

/** The listener registered with the gateway. */
function registeredListener(): Listener {
  const calls = mocked(setContactStatusListener).mock.calls;
  const last = calls[calls.length - 1];
  if (!last || typeof last[0] !== 'function') throw new Error('no listener was registered');
  return last[0] as Listener;
}

/** A log method of a module, spied on: it counts the lines whatever LOG_LEVEL is. */
function spyLog(module: string, level: 'info' | 'error' | 'warning'): jest.SpyInstance {
  return jest.spyOn(getLogger(module), level);
}

/** Let the promise chains of the mocks run to their end (no timer is involved). */
async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

/** The extension is shared and WebRTC again, without a sidecar (a fresh case inside one test). */
function sharedAgain(): void {
  asterisk.live = 'ready';
  asterisk.sidecars = [];
}

/**
 * The PBX fake extension by extension, for tests with more than one shared endpoint: the set
 * names the main endpoints Asterisk loads as plain, and an apply makes the extension being
 * written plain, as it does on a real PBX.
 */
function plainEach(): Set<string> {
  const plain = new Set<string>();
  let written = '';
  mocked(dbm.writeExtensionWebrtc).mockImplementation(async (ext: string) => {
    written = ext;
    return { ok: true };
  });
  mocked(reloadAsteriskSipDetail).mockImplementation(async () => {
    plain.add(written);
    return { ok: true, error: null };
  });
  mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext.endsWith('w') || !plain.has(ext) ? READY_DETAIL : PLAIN_DETAIL) }));
  return plain;
}

/** Nothing was written to the PBX, nothing to the Desk's flag, no attempt was recorded. */
function expectNothingWritten(): void {
  expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
  expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  expect(provisionSidecar).not.toHaveBeenCalled();
  expect(dbm.insertAuditLog).not.toHaveBeenCalled();
}

// ---------------------------------------------------------------------------
// The PBX as the guard sees it, changed by what the repair does
// ---------------------------------------------------------------------------

/** `live`: what Asterisk loads for the main endpoints (the companion is always WebRTC); `sidecars`: the Desk's block. */
const asterisk: { live: 'ready' | 'plain'; sidecars: string[] } = { live: 'ready', sidecars: [] };

const ENV_KEYS = ['OPDESK_SHADOW', 'PBX', 'WEBRTC_AUTO_PROVISION'];

beforeAll(() => {
  setLogLevel('CRITICAL');
});

beforeEach(() => {
  jest.useFakeTimers();
  // The resets unregister listeners and timers, so the call records are cleared after them.
  guard.resetSharedGuardForTests();
  zombieGuard.resetZombieGuardForTests();
  jest.clearAllMocks();
  for (const k of ENV_KEYS) delete process.env[k];
  for (const k of Object.keys(settings)) delete settings[k];
  settings.PBX = 'Issabel';
  asterisk.live = 'ready';
  asterisk.sidecars = [];
  runtimeMock.monitor = monitorFake;
  mocked(dbm.getSetting).mockImplementation(async (key: string, fallback: string | null = null) => (key in settings ? settings[key] : fallback));
  mocked(dbm.getAllUsers).mockResolvedValue([]);
  mocked(dbm.insertAuditLog).mockResolvedValue(true);
  mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: true });
  mocked(dbm.setUsersWebrtcFlag).mockResolvedValue(true);
  mocked(dbm.getExtensionDialContext).mockResolvedValue({ context: 'from-internal', mailboxes: '2@device' });
  mocked(dbm.getExtensionsWithWebrtcFromUsers).mockResolvedValue([]);
  // The starting point of every wired path: Asterisk loads the endpoint as WebRTC, a desk phone is registered on it.
  mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext.endsWith('w') || asterisk.live === 'ready' ? READY_DETAIL : PLAIN_DETAIL) }));
  mocked(endpointContacts).mockResolvedValue([DESK_CONTACT]);
  mocked(listSidecars).mockImplementation(async () =>
    asterisk.sidecars.map((extension) => ({ extension, secret: FIXTURE_SECRET, calleridName: 'Ann', context: 'from-internal', mailboxes: `${extension}@device` })),
  );
  // The apply lands: Asterisk shows the plain profile from now on.
  mocked(reloadAsteriskSipDetail).mockImplementation(async () => {
    asterisk.live = 'plain';
    return { ok: true, error: null };
  });
  mocked(provisionSidecar).mockImplementation(async (ext: string) => {
    asterisk.sidecars.push(ext);
    return { ok: true as const, written: true, secret: FIXTURE_SECRET };
  });
  monitorFake.sendActionWithEvents.mockResolvedValue([]);
  monitorFake.sendAsync.mockResolvedValue(HANGUP_OK);
  // No SIP transports file unless a test sets one: the endpoint's transport is not judged.
  transportsFile = null;
  mocked(fs.readFileSync).mockImplementation((file, options) => {
    if (file === readiness.TRANSPORT_CONFIGURATION) {
      if (transportsFile === null) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${readiness.TRANSPORT_CONFIGURATION}'`), { code: 'ENOENT' });
      }
      return transportsFile;
    }
    return realReadFileSync(file, options);
  });
});

afterEach(() => {
  // While the fake clock is still in place, so the timers it holds are the ones cleared.
  guard.resetSharedGuardForTests();
  zombieGuard.resetZombieGuardForTests();
  jest.useRealTimers();
  for (const k of ENV_KEYS) delete process.env[k];
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe('shared guard: the event trigger', () => {
  test('a ContactStatus event checks its AOR once the grace period is over, and repairs it without any browser', async () => {
    guard.startSharedGuard();
    const line = spyLog('services.webrtc_readiness', 'info'); // after the start line of the guard
    guard.onSharedContactStatus({ ...REGISTERED });

    await jest.advanceTimersByTimeAsync(GRACE - 1);
    expectNothingWritten();

    await jest.advanceTimersByTimeAsync(1);
    // The plain profile with the PBX flavour of the setting, one apply, then the companion endpoint.
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('2', false, 'Issabel', { fixCodecs: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(provisionSidecar).toHaveBeenCalledTimes(1);
    expect(asterisk).toEqual({ live: 'plain', sidecars: ['2'] });
    // One attempt, recorded under the guard: its log line, its audit row, no actor.
    expect(line.mock.calls.filter((c) => c[0] === 'WebRTC shared-extension repair for extension %s: %s')).toEqual([['WebRTC shared-extension repair for extension %s: %s', '2', 'sidecar']]);
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    const [action, entityType, opts] = mocked(dbm.insertAuditLog).mock.calls[0] as [string, string, Record<string, unknown>];
    expect([action, entityType]).toEqual(['update', 'extension']);
    expect(opts).toMatchObject({ actorExt: null, actorUserId: null, entityId: '2', summary: 'shared-extension repair: sidecar' });
    expect(JSON.parse(opts.detail as string)).toMatchObject({ trigger: 'shared-guard', provisioning: 'sidecar' });
    expect(String(opts.detail)).not.toContain(FIXTURE_SECRET);
  });

  test('the PBX flavour is read the way the controller does: the setting, else the environment, else nothing', async () => {
    guard.startSharedGuard();
    process.env.PBX = 'FreePBX';
    settings.PBX = 'Issabel';
    guard.onSharedContactStatus({ ...REGISTERED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(dbm.writeExtensionWebrtc).toHaveBeenLastCalledWith('2', false, 'Issabel', { fixCodecs: false }); // the setting wins

    sharedAgain();
    delete settings.PBX;
    guard.onSharedContactStatus({ ...REGISTERED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(dbm.writeExtensionWebrtc).toHaveBeenLastCalledWith('2', false, 'FreePBX', { fixCodecs: false });

    sharedAgain();
    delete process.env.PBX;
    guard.onSharedContactStatus({ ...REGISTERED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(dbm.writeExtensionWebrtc).toHaveBeenLastCalledWith('2', false, null, { fixCodecs: false });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(3);
  });

  test('an event inside the grace period does not schedule a second check; the next event after it does', async () => {
    mocked(endpointContacts).mockResolvedValue([WS_CONTACT]); // browsers only: a check reads, and never repairs
    guard.startSharedGuard();
    guard.onSharedContactStatus({ ...REGISTERED });
    guard.onSharedContactStatus({ ...REGISTERED, ContactStatus: 'Reachable' }); // AOR 2 again, inside the grace period

    await jest.advanceTimersByTimeAsync(GRACE);
    expect(mocked(liveEndpointDetail).mock.calls.map((call) => call[0])).toEqual(['2']); // one check
    expect(endpointContacts).toHaveBeenCalledTimes(1);
    expectNothingWritten();

    // The timer is gone: the next event schedules a fresh check.
    guard.onSharedContactStatus({ ...REGISTERED, ContactStatus: 'Removed' });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(mocked(liveEndpointDetail).mock.calls.map((call) => call[0])).toEqual(['2', '2']);
  });

  test('one check per AOR: events of two extensions check both', async () => {
    mocked(endpointContacts).mockResolvedValue([WS_CONTACT]);
    guard.startSharedGuard();
    guard.onSharedContactStatus({ ...REGISTERED });
    guard.onSharedContactStatus({ ...REGISTERED, AOR: '5', EndpointName: '5' });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(mocked(liveEndpointDetail).mock.calls.map((call) => call[0])).toEqual(['2', '5']);
  });

  test('the event is a trigger only: what it says about the contact decides nothing, the live state does', async () => {
    guard.startSharedGuard();
    // The event says the contact is gone; the live state still shows the desk phone.
    guard.onSharedContactStatus({ ...REMOVED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
  });

  test('an event without an AOR is ignored', async () => {
    guard.startSharedGuard();
    guard.onSharedContactStatus({ Event: 'ContactStatus', ContactStatus: 'Created', URI: DESK_CONTACT.uri });
    guard.onSharedContactStatus({ Event: 'ContactStatus', ContactStatus: 'Created', AOR: '  ', EndpointName: '' });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  test('one check per extension at a time: a second call answers false at once and never writes twice', async () => {
    guard.startSharedGuard();
    let release!: (value: { ok: true }) => void;
    mocked(dbm.writeExtensionWebrtc).mockImplementation(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          release = resolve;
        }),
    );
    const first = guard.checkSharedExtension('2');
    const second = guard.checkSharedExtension('2');
    expect(await second).toBe(false); // at once: the first is still writing
    await settle();
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    release({ ok: true });
    expect(await first).toBe(true);
    // The first is over, and the extension is not left as "being checked".
    expect(await guard.checkSharedExtension('2')).toBe(false); // the sidecar exists now
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------

describe('shared guard: started, stopped, shadow', () => {
  test('start leaves one interval behind and stop clears it; twice is harmless', () => {
    guard.startSharedGuard();
    guard.startSharedGuard(); // already running: no second interval
    expect(jest.getTimerCount()).toBe(1);
    guard.stopSharedGuard();
    guard.stopSharedGuard();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('a stop drops the pending check, and the handler does nothing any more', async () => {
    guard.startSharedGuard();
    guard.onSharedContactStatus({ ...REGISTERED }); // a check is pending
    guard.stopSharedGuard();
    guard.onSharedContactStatus({ ...REGISTERED }); // not running
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  test('a guard that is not running does nothing: no check, no sweep, no users read', async () => {
    guard.onSharedContactStatus({ ...REGISTERED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(await guard.checkSharedExtension('2')).toBe(false);
    expect(await guard.sweepShared()).toBe(0);
    await jest.advanceTimersByTimeAsync(SWEEP);
    expect(dbm.getAllUsers).not.toHaveBeenCalled();
    expect(listSidecars).not.toHaveBeenCalled();
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  test('a shadow instance repairs nothing: no block, no Asterisk, no users read', async () => {
    process.env.OPDESK_SHADOW = '1';
    guard.startSharedGuard(); // running, so it is the shadow rule and not "not running" that answers
    guard.onSharedContactStatus({ ...REGISTERED });
    await jest.advanceTimersByTimeAsync(GRACE);
    expect(await guard.checkSharedExtension('2')).toBe(false);
    expect(await guard.sweepShared()).toBe(0);
    expect(dbm.getAllUsers).not.toHaveBeenCalled();
    expect(listSidecars).not.toHaveBeenCalled();
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  test('WEBRTC_AUTO_PROVISION=false repairs nothing: the administrator switched it off', async () => {
    settings.WEBRTC_AUTO_PROVISION = 'false';
    guard.startSharedGuard();
    expect(await guard.checkSharedExtension('2')).toBe(false);
    expect(await guard.sweepShared()).toBe(0);
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  const steadyCases: Array<[string, 'ready' | 'plain', typeof DESK_CONTACT[] | null]> = [
    ['a plain live endpoint', 'plain', [DESK_CONTACT]],
    ['WebSocket-only contacts', 'ready', [WS_CONTACT]],
    ['no contact', 'ready', []],
    ['unknown devices', 'ready', null],
  ];
  test.each(steadyCases)('%s: the check reads, repairs nothing', async (_why, live, contacts) => {
    asterisk.live = live;
    mocked(endpointContacts).mockResolvedValue(contacts);
    guard.startSharedGuard();
    expect(await guard.checkSharedExtension('2')).toBe(false);
    expect(liveEndpointDetail).toHaveBeenCalledWith('2');
    expectNothingWritten();
  });
});

// ---------------------------------------------------------------------------

describe('shared guard sweep', () => {
  test("the sweep visits the active Desk users' extensions once each and answers the number repaired", async () => {
    mocked(dbm.getAllUsers).mockResolvedValue(USERS);
    // Extension 6002 is plain already; extension 2 (two users, one padded) is shared and WebRTC.
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({
      ...(ext === '6002' ? PLAIN_DETAIL : ext.endsWith('w') || asterisk.live === 'ready' ? READY_DETAIL : PLAIN_DETAIL),
    }));
    guard.startSharedGuard();

    await jest.advanceTimersByTimeAsync(SWEEP - 1);
    expect(dbm.getAllUsers).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(dbm.getAllUsers).toHaveBeenCalledTimes(1);
    // 2: the decision, the re-check after the apply, the companion; 6002: the decision only.
    expect(mocked(liveEndpointDetail).mock.calls.map((call) => call[0])).toEqual(['2', '2', '2w', '6002']);
    expect(mocked(dbm.writeExtensionWebrtc).mock.calls.map((call) => call[0])).toEqual(['2']);
    expect(asterisk).toEqual({ live: 'plain', sidecars: ['2'] });
    expect(await guard.sweepShared()).toBe(0); // nothing left to repair
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
  });

  test('sweepShared answers how many extensions were repaired', async () => {
    mocked(dbm.getAllUsers).mockResolvedValue([
      { id: 1, username: 'admin', extension: '2', is_active: 1 },
      { id: 2, username: 'agent5', extension: '5', is_active: 1 },
      { id: 3, username: 'agent7', extension: '7', is_active: 1 },
    ]);
    const plain = plainEach();
    plain.add('7'); // repaired before: plain, its desk phone works
    guard.startSharedGuard();
    expect(await guard.sweepShared()).toBe(2); // 2 and 5 are shared and WebRTC; 7 is plain already
    expect(mocked(dbm.writeExtensionWebrtc).mock.calls.map((call) => call[0])).toEqual(['2', '5']);
    expect(asterisk.sidecars).toEqual(['2', '5']);
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(2);
    expect(await guard.sweepShared()).toBe(0); // nothing left to repair
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(2);
  });

  test('the sweep does not overlap', async () => {
    mocked(dbm.getAllUsers).mockResolvedValue([USERS[0]]);
    let release!: (value: { ok: true }) => void;
    mocked(dbm.writeExtensionWebrtc).mockImplementation(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          release = resolve;
        }),
    );
    guard.startSharedGuard();

    await jest.advanceTimersByTimeAsync(SWEEP); // the first sweep starts and waits at the write
    expect(dbm.getAllUsers).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(SWEEP); // the next interval: the first sweep still runs
    expect(dbm.getAllUsers).toHaveBeenCalledTimes(1);

    release({ ok: true });
    await settle();
    expect(asterisk.sidecars).toEqual(['2']);

    await jest.advanceTimersByTimeAsync(SWEEP); // the first sweep is over: the next one runs
    expect(dbm.getAllUsers).toHaveBeenCalledTimes(2);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1); // and finds nothing to repair
  });

  test('a check that throws is logged, and the sweep goes on with the next extension', async () => {
    mocked(dbm.getAllUsers).mockResolvedValue([
      { id: 1, username: 'admin', extension: '2', is_active: 1 },
      { id: 2, username: 'agent5', extension: '5', is_active: 1 },
    ]);
    // The first read of the PBX flavour (extension 2) is lost; the next one answers.
    let lost = true;
    mocked(dbm.getSetting).mockImplementation(async (key: string, fallback: string | null = null) => {
      if (key === 'PBX' && lost) {
        lost = false;
        throw new Error('database gone');
      }
      return key in settings ? settings[key] : fallback;
    });
    const error = spyLog('services.webrtc_shared_guard', 'error');
    plainEach();
    guard.startSharedGuard();

    expect(await guard.sweepShared()).toBe(1); // extension 5, although the check of extension 2 failed
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]).toEqual(['shared guard: check of extension %s failed: %s', '2', new Error('database gone')]);
    expect(mocked(dbm.writeExtensionWebrtc).mock.calls.map((call) => call[0])).toEqual(['5']);
    // contained: the next sweep checks again, and repairs the extension whose check had failed
    expect(await guard.sweepShared()).toBe(1);
    expect(mocked(dbm.writeExtensionWebrtc).mock.calls.map((call) => call[0])).toEqual(['5', '2']);
    expect(dbm.getAllUsers).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
  });

  test('a failing user read is logged and changes nothing; the next sweep runs', async () => {
    mocked(dbm.getAllUsers).mockRejectedValue(new Error('database gone'));
    const error = spyLog('services.webrtc_shared_guard', 'error');
    guard.startSharedGuard();
    await jest.advanceTimersByTimeAsync(SWEEP);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0][0]).toBe('shared guard: sweep failed: %s');
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expectNothingWritten();

    mocked(dbm.getAllUsers).mockResolvedValue([]);
    expect(await guard.sweepShared()).toBe(0);
    expect(dbm.getAllUsers).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// A DTLS endpoint behind a non-WebSocket transport. The browser cannot use it, but it is the
// DTLS media that breaks the desk phone: the guard repairs it like a usable one.
// ---------------------------------------------------------------------------

describe('shared guard: a DTLS endpoint behind a non-WebSocket transport', () => {
  /** The main endpoint stays pinned while Asterisk loads it as WebRTC and is plain once the apply landed; the companion names no transport, as ever. */
  const pinned = () =>
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({
      ...(ext.endsWith('w') ? READY_DETAIL : asterisk.live === 'ready' ? PINNED_DETAIL : PLAIN_DETAIL),
    }));

  test('a desk phone on it is repaired: the plain profile back, one apply, the companion, recorded under the guard', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    pinned();
    guard.startSharedGuard();
    expect(await guard.checkSharedExtension('2')).toBe(true);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('2', false, 'Issabel', { fixCodecs: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(provisionSidecar).toHaveBeenCalledTimes(1);
    expect(asterisk).toEqual({ live: 'plain', sidecars: ['2'] });
    // The decision, the re-check after the apply, the companion.
    expect(mocked(liveEndpointDetail).mock.calls.map((call) => call[0])).toEqual(['2', '2', '2w']);
    const [, , opts] = mocked(dbm.insertAuditLog).mock.calls[0] as [string, string, Record<string, unknown>];
    expect(opts).toMatchObject({ actorExt: null, actorUserId: null, entityId: '2', summary: 'shared-extension repair: sidecar' });
    expect(JSON.parse(opts.detail as string)).toMatchObject({ trigger: 'shared-guard', provisioning: 'sidecar' });
    // Repaired: the companion stands, and the next check reads nothing.
    expect(await guard.checkSharedExtension('2')).toBe(false);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
  });

  const steadyCases: Array<[string, typeof DESK_CONTACT[] | null]> = [
    ['browsers only', [WS_CONTACT]],
    ['no contact', []],
    ['unknown devices', null],
  ];
  test.each(steadyCases)('%s on it: nothing to repair, the endpoint is left as it is', async (_why, contacts) => {
    transportsFile = ISSABEL_TRANSPORTS;
    pinned();
    mocked(endpointContacts).mockResolvedValue(contacts);
    guard.startSharedGuard();
    expect(await guard.checkSharedExtension('2')).toBe(false);
    expectNothingWritten();
  });

  test('a plain endpoint behind the same transport is not repaired: it has no DTLS media to give back', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    asterisk.live = 'plain';
    pinned();
    guard.startSharedGuard();
    expect(await guard.checkSharedExtension('2')).toBe(false);
    expectNothingWritten();
  });

  test('no transports file: the endpoint answers ready as before, and a desk phone on it is repaired on the media alone', async () => {
    pinned();
    guard.startSharedGuard();
    expect(await guard.checkSharedExtension('2')).toBe(true);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('2', false, 'Issabel', { fixCodecs: false });
  });

  test('through the lifespan listener, on the ContactStatus event of the desk phone', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    pinned();
    await lifespan.startup();
    registeredListener()({ ...REGISTERED });
    await jest.advanceTimersByTimeAsync(BOTH_GRACE);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('2', false, 'Issabel', { fixCodecs: false });
    expect(asterisk).toEqual({ live: 'plain', sidecars: ['2'] });
    // A device is registered: the zombie guard has nobody to hang up on.
    expect(monitorFake.sendActionWithEvents).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The lifespan wiring: sip-push holds ONE ContactStatus listener, so core/lifespan registers
// a dispatcher for both guards.
// ---------------------------------------------------------------------------

describe('lifespan wiring of the two WebRTC guards', () => {
  test('startup starts the gateway first, then both guards behind ONE listener', async () => {
    await lifespan.startup();
    expect(mocked(sipPush.start).mock.invocationCallOrder[0]).toBeLessThan(mocked(setContactStatusListener).mock.invocationCallOrder[0]);
    // The zombie guard's own listener was replaced by the dispatcher: the last registration is a function, and the only one left.
    expect(typeof registeredListener()).toBe('function');
    expect(jest.getTimerCount()).toBe(2); // the sweep of each guard
  });

  test('a ContactStatus event reaches both guards: the zombie guard reads the line, the shared guard the sidecar block', async () => {
    await lifespan.startup();
    // A WebRTC endpoint without any contact, and a call left on the line: the zombie guard's case.
    mocked(endpointContacts).mockResolvedValue([]);
    monitorFake.sendActionWithEvents.mockResolvedValue([{ ...ZOMBIE_ROW }]);
    registeredListener()({ ...REMOVED });
    await jest.advanceTimersByTimeAsync(BOTH_GRACE);
    // ... the zombie guard read the endpoint and hung the call up ...
    expect(monitorFake.sendActionWithEvents).toHaveBeenCalledTimes(1);
    expect(monitorFake.sendAsync).toHaveBeenCalledWith('Hangup', { Channel: 'PJSIP/2-00000000' });
    // ... and the shared guard looked for a sidecar and read the endpoint too (browsers only: no repair).
    expect(listSidecars).toHaveBeenCalledTimes(1);
    expect(mocked(liveEndpointDetail).mock.calls.map((call) => call[0])).toEqual(['2', '2']);
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('through the lifespan listener a desk phone on a WebRTC endpoint is repaired, and the zombie guard leaves the line alone', async () => {
    await lifespan.startup();
    monitorFake.sendActionWithEvents.mockResolvedValue([{ ...ZOMBIE_ROW }]);
    registeredListener()({ ...REGISTERED });
    await jest.advanceTimersByTimeAsync(BOTH_GRACE);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('2', false, 'Issabel', { fixCodecs: false });
    expect(asterisk).toEqual({ live: 'plain', sidecars: ['2'] });
    // A device is registered: the zombie guard has nobody to hang up on.
    expect(monitorFake.sendActionWithEvents).not.toHaveBeenCalled();
    expect(monitorFake.sendAsync).not.toHaveBeenCalled();
  });

  test('shutdown stops the shared guard before the zombie guard, removes the listener and clears every timer', async () => {
    await lifespan.startup();
    const listener = registeredListener();
    const sharedStop = jest.spyOn(guard, 'stopSharedGuard');
    const zombieStop = jest.spyOn(zombieGuard, 'stopZombieGuard');
    await lifespan.shutdown();
    expect(sharedStop).toHaveBeenCalledTimes(1);
    expect(zombieStop).toHaveBeenCalledTimes(1);
    expect(sharedStop.mock.invocationCallOrder[0]).toBeLessThan(zombieStop.mock.invocationCallOrder[0]);
    expect(setContactStatusListener).toHaveBeenLastCalledWith(null);
    expect(jest.getTimerCount()).toBe(0);
    expect(await guard.sweepShared()).toBe(0);

    // The listener the gateway held does nothing any more.
    jest.clearAllMocks();
    listener({ ...REGISTERED });
    await jest.advanceTimersByTimeAsync(BOTH_GRACE);
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  test('without a call monitor the zombie guard does not start, the shared guard still does', async () => {
    runtimeMock.monitor = null;
    try {
      await lifespan.startup();
      expect(await zombieGuard.checkExtensionZombies('2')).toEqual([]);
      expect(await guard.checkSharedExtension('2')).toBe(true);
      expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    } finally {
      runtimeMock.monitor = monitorFake;
    }
  });

  test('startup asks for a put-off PBX apply again, last of all: a change saved before the Desk stopped still has to reach the PBX', async () => {
    await lifespan.startup();
    expect(resumeDeferredApplies).toHaveBeenCalledTimes(1);
    // After every service: the guards it starts after are up.
    expect(mocked(sipPush.start).mock.invocationCallOrder[0]).toBeLessThan(mocked(resumeDeferredApplies).mock.invocationCallOrder[0]);
    expect(mocked(setContactStatusListener).mock.invocationCallOrder[0]).toBeLessThan(mocked(resumeDeferredApplies).mock.invocationCallOrder[0]);
    expect(jest.getTimerCount()).toBe(2); // the sweeps of the guards; the apply itself is mocked here
  });

  test('not on a boot where a startup step failed: nothing is applied on its own then, and it is said', async () => {
    jest.spyOn(guard, 'startSharedGuard').mockImplementationOnce(() => {
      throw new Error('AMI down');
    });
    const error = spyLog('core.lifespan', 'error');
    const warning = spyLog('core.lifespan', 'warning');
    await lifespan.startup();
    expect(resumeDeferredApplies).not.toHaveBeenCalled();
    expect(error.mock.calls.filter((c) => c[0] === 'Startup step %s failed: %s')).toHaveLength(1);
    expect(warning.mock.calls.map((c) => c[0])).toEqual(['A put-off PBX apply is not scheduled: %d startup step(s) failed']);
    // The next healthy start asks for it.
    jest.clearAllMocks();
    await lifespan.startup();
    expect(resumeDeferredApplies).toHaveBeenCalledTimes(1);
  });
});
