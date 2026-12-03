/**
 * Softphone routes: /api/webrtc/config URL building, /api/me/sip-password, the Medut setup
 * data, the WebRTC switch, and extension-config (own + API-key lookup).
 */

const settings: Record<string, string> = {};
const PROFILE: Record<string, string> = {
  username: '100', secret: 's3cret', media_encryption: 'dtls', icesupport: 'yes', avpf: 'yes', rtcp_mux: 'yes', allow: 'opus,ulaw', transport: '',
};

jest.mock(
  '../src/db/db-manager',
  () => ({
    getSetting: jest.fn(async (key: string, fallback: string | null = null) => (key in settings ? settings[key] : fallback)),
    getUserById: jest.fn(),
    getUserByUsername: jest.fn(),
    getUserByExtension: jest.fn(),
    verifyUserPassword: jest.fn(async (hash: string, pw: string) => hash === `hash:${pw}`),
    getUserWebrtcCredentials: jest.fn(),
    getExtensionSecretFromDb: jest.fn(async () => 's3cret'),
    getExtensionNamesFromDb: jest.fn(async () => ({ '100': 'PBX Ann' })),
    getExtensionMaxContacts: jest.fn(async () => 2),
    setExtensionMaxContacts: jest.fn(async () => true),
    SINGLE_DEVICE_MAX_CONTACTS: 1,
    MULTI_DEVICE_MAX_CONTACTS: 2,
    setExtensionSecretInPbx: jest.fn(async () => true),
    getExtensionSipProfile: jest.fn(),
    parseCodecList: (value: string | null | undefined) => [
      ...new Set((value || '').split(/[,&]/).map((c) => c.trim().toLowerCase()).filter(Boolean)),
    ],
    getPbxDefaultCodecs: jest.fn(async () => ['alaw', 'ulaw']),
    getExtensionsWithWebrtcFromUsers: jest.fn(async () => [
      { extension: '100', name: 'Ann', webrtc: 'yes' },
      { extension: '101', name: 'Bob', webrtc: 'no' },
    ]),
    deskHasExtension: jest.fn(async () => true),
    writeExtensionWebrtc: jest.fn(async () => ({ ok: true })),
    setUsersWebrtcFlag: jest.fn(async () => true),
    insertAuditLog: jest.fn(async () => true),
    getExtensionDialContext: jest.fn(async (ext: string) => ({ context: 'from-internal', mailboxes: `${ext}@device` })),
    // A PJSIP device unless a test says chan_sip: `undefined` reads as "not chan_sip" too.
    getExtensionDeviceTech: jest.fn(async () => 'pjsip'),
    ISSABEL_DTLS_CERTIFICATE: '/etc/asterisk/keys/asterisk.pem',
  }));
jest.mock('../src/core/security', () => ({ principalOf: (req: { principal?: unknown }) => req.principal ?? null }));
jest.mock('../src/services/dialplan', () => ({
  reloadAsteriskSipDetail: jest.fn(async () => ({ ok: true, error: null })),
  applyNotDoneMessage: (outcome: { deferred?: boolean }, fallback: string) => (outcome && outcome.deferred ? 'put off until the line is free' : fallback),
  pbxApplyCommand: jest.fn(() => 'fwconsole reload'),
}));
jest.mock('../src/services/sip-push', () => ({
  publicHost: jest.fn(async () => ''),
  liveEndpointDetail: jest.fn(),
  endpointContacts: jest.fn(async () => []),
  amiAction: jest.fn(),
}));
jest.mock('../src/api/respond', () => ({ respond: (data: unknown) => ({ data }) }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as dbm from '../src/db/db-manager';
import { getLogger } from '../src/core/logger';
import { amiAction, endpointContacts, liveEndpointDetail, publicHost } from '../src/services/sip-push';
import { reloadAsteriskSipDetail } from '../src/services/dialplan';
import { resetProvisioningState } from '../src/services/webrtc-readiness';
import { AUTH_POLICY } from '../src/api/routing';
import { DEFAULT_STUN_SERVERS, pjsipTransportType, SoftphoneController } from '../src/api/routes/softphone.controller';

const ctl = new SoftphoneController();
const mocked = (fn: unknown) => fn as jest.Mock;
/** The two read-only CLI listings the readiness answer starts with (the WebSocket server, the codecs). */
const READ_COMMANDS = ['module show like res_pjsip_transport_websocket', 'core show codecs audio'];
/**
 * `core show codecs audio` as Asterisk 18.23.1 on the owner's Issabel prints it (format, type,
 * name, codec name, description). The fake AMI answers it unless a test makes the listing
 * unreadable: a Manager interface that answers knows Asterisk's codecs.
 */
const CODEC_LISTING = ['alaw', 'g722', 'opus', 'ulaw'].map(
  (codec, index) => `${String(index + 2).padStart(8)} audio ${codec.padEnd(12)} ${codec.padEnd(16)} (${codec})`,
);
/** The AMI calls that change anything: every call but the two read-only listings. */
const writes = () =>
  (amiAction as jest.Mock).mock.calls.filter((c) => !(c[0] === 'Command' && READ_COMMANDS.includes(String(c[1]?.Command))));
const AGENT = { id: 7, username: 'ann', role: 'agent', extension: '100', allowed_agent_extensions: ['100'] };
const USER_ROW = { id: 7, username: 'ann', extension: '100', name: 'Ann', role: 'agent', is_active: 1, password_hash: 'hash:pw' };

// The live endpoint of AMI PJSIPShowEndpoint, as Asterisk 20 on Issabel answers it.
const READY_DETAIL: Record<string, string> = {
  ObjectName: '100',
  MediaEncryption: 'dtls',
  IceSupport: 'true',
  UseAvpf: 'true',
  RtcpMux: 'true',
  DtlsCertFile: '',
  DtlsAutoGenerateCert: 'Yes',
  Transport: '',
  Allow: '(ulaw|alaw|gsm|opus|g729)',
};
const PLAIN_DETAIL: Record<string, string> = {
  ObjectName: '100',
  MediaEncryption: 'no',
  IceSupport: 'false',
  UseAvpf: 'false',
  RtcpMux: 'false',
  DtlsCertFile: '',
  DtlsAutoGenerateCert: 'No',
  Transport: 'transport-udp',
  Allow: '(ulaw|alaw|gsm)',
};
const WS_CONTACT = {
  id: 'c1',
  uri: 'sip:jesd58h7@127.0.0.1:39480;transport=ws;x-ast-orig-host=6as8g8oscmdr.invalid:0',
  user_agent: 'SIP.js/0.21.1',
  expires: 600,
};
const DESK_PHONE = { id: 'p1', uri: 'sip:100@10.0.0.9:5060;transport=udp', user_agent: 'Yealink T42S 66.84.0.25', expires: 3600 };
/** The companion endpoint of extension 2, as Asterisk answers it once the sidecar is loaded. */
const SIDECAR_DETAIL: Record<string, string> = { ...READY_DETAIL, ObjectName: '2w' };
const DESK_PHONE_OF_2 = { ...DESK_PHONE, uri: 'sip:2@10.0.0.9:5060;transport=udp' };

// The astdb behind the AMI mock (the browser sidecar routes inbound calls through it): `${Family}/${Key}` -> Val.
const astdb = new Map<string, string>();

/** The AMI of Asterisk 20 for the four actions the sidecar uses. */
function fakeAmi(name: string, params: Record<string, string>): { response: Record<string, string | string[]>; events: Array<Record<string, string>> } {
  if (name === 'DBGet') {
    const val = astdb.get(`${params.Family}/${params.Key}`);
    if (val === undefined) return { response: { Response: 'Error', Message: 'Key not found' }, events: [] };
    return {
      response: { Response: 'Success', EventList: 'start', Message: 'Result will follow' },
      events: [{ Event: 'DBGetResponse', Family: params.Family, Key: params.Key, Val: val }],
    };
  }
  if (name === 'DBPut') {
    astdb.set(`${params.Family}/${params.Key}`, params.Val);
    return { response: { Response: 'Success', Message: 'Updated database successfully' }, events: [] };
  }
  if (name === 'DBDelTree') {
    for (const key of [...astdb.keys()]) if (key.startsWith(`${params.Family}/${params.Key}`)) astdb.delete(key);
    return { response: { Response: 'Success', Message: 'Key deleted' }, events: [] };
  }
  if (name === 'Command') {
    return {
      response: {
        Response: 'Success',
        Message: 'Command output follows',
        ...(params.Command === READ_COMMANDS[1] ? { Output: CODEC_LISTING } : {}),
      },
      events: [{ Event: 'CommandOutput', Output: params.Command }],
    };
  }
  return { response: { Response: 'Error', Message: 'Action not found' }, events: [] };
}

function req(over: Record<string, unknown> = {}, headers: Record<string, string> = { host: '10.0.0.5' }) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { params: {}, query: {}, body: {}, principal: AGENT, header: (n: string) => lower[n.toLowerCase()], ...over } as never;
}

const ENV_KEYS = ['OPDESK_DOMAIN', 'NGINX_HTTPS_PORT', 'WEBRTC_PBX_SERVER', 'OPDESK_BASE_PATH', 'WEBRTC_AUTO_PROVISION', 'OPDESK_SHADOW', 'PBX'];

// The Desk's sidecar block lives in a file of a fresh temp directory: never the real path.
let tmpDir = '';
let confPath = '';

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opdesk-softphone-routes-'));
  confPath = path.join(tmpDir, 'pjsip_custom.conf');
  process.env.OPDESK_PJSIP_CUSTOM_CONF = confPath;
});

afterAll(() => {
  delete process.env.OPDESK_PJSIP_CUSTOM_CONF;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(settings)) delete settings[k];
  for (const k of ENV_KEYS) delete process.env[k];
  // No sidecar block and an empty astdb: every test starts without one.
  fs.rmSync(confPath, { force: true, recursive: true });
  astdb.clear();
  mocked(dbm.getUserById).mockResolvedValue({ ...USER_ROW });
  mocked(dbm.getUserByUsername).mockResolvedValue({ ...USER_ROW });
  mocked(dbm.getUserByExtension).mockResolvedValue({ ...USER_ROW });
  mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE });
  mocked(publicHost).mockResolvedValue('');
  // Readiness: a capable live endpoint, nothing to provision. A name ending in `w` is the
  // companion endpoint of the extension.
  resetProvisioningState();
  mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext.endsWith('w') ? SIDECAR_DETAIL : READY_DETAIL) }));
  mocked(endpointContacts).mockResolvedValue([]);
  mocked(amiAction).mockImplementation(fakeAmi);
  mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: true, error: null });
  mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: true });
  mocked(dbm.deskHasExtension).mockResolvedValue(true);
  mocked(dbm.setUsersWebrtcFlag).mockResolvedValue(true);
});
afterEach(() => jest.restoreAllMocks());

describe('/api/webrtc/config', () => {
  test('an empty server setting keeps the standalone SIP websocket prefix', async () => {
    process.env.OPDESK_BASE_PATH = '/MytellDesk/';
    expect((await ctl.webrtcConfig(req())).server).toBe('wss://10.0.0.5/MytellDesk/sip-ws');
  });

  test('a legacy direct-Asterisk URL falls back to the installed prefix', async () => {
    process.env.OPDESK_BASE_PATH = '/MytellDesk/';
    settings.WEBRTC_PBX_SERVER = 'wss://10.0.0.5:8089/ws';
    expect((await ctl.webrtcConfig(req())).server).toBe('wss://10.0.0.5/MytellDesk/sip-ws');
  });

  test('a configured public domain port replaces the request port exactly once', async () => {
    process.env.OPDESK_BASE_PATH = '/MytellDesk/';
    process.env.OPDESK_DOMAIN = 'pbx.example.com:9443';
    expect((await ctl.webrtcConfig(req({}, { host:'10.0.0.5:8443' }))).server).toBe('wss://pbx.example.com:9443/MytellDesk/sip-ws');
  });

  test('a stored custom websocket path is preserved with a standalone base', async () => {
    process.env.OPDESK_BASE_PATH = '/MytellDesk/';
    settings.WEBRTC_PBX_SERVER = 'wss://sip.example.com/custom';
    expect((await ctl.webrtcConfig(req())).server).toBe('wss://sip.example.com/custom');
  });

  test('host from the request, plus the Nginx port when the Host header has none', async () => {
    process.env.NGINX_HTTPS_PORT = '8443';
    mocked(dbm.getUserWebrtcCredentials).mockResolvedValue({ extension: '100' });
    expect(await ctl.webrtcConfig(req())).toEqual({
      server: 'wss://10.0.0.5:8443/sip-ws',
      extension: '100',
      extension_secret: 's3cret',
      display_extension: null,
      webrtc_ready: true,
      provisioning: 'ready',
      notice: null,
      ice_servers: DEFAULT_STUN_SERVERS,
    });
  });

  test('a bare IP becomes the configured domain; the legacy :8089 setting is ignored', async () => {
    process.env.OPDESK_DOMAIN = 'pbx.example.com';
    settings.WEBRTC_PBX_SERVER = 'wss://10.0.0.5:8089/ws';
    mocked(dbm.getUserWebrtcCredentials).mockResolvedValue(null);
    const r = req({}, { 'x-forwarded-host': '10.0.0.5:8443, proxy', host: 'ignored' });
    expect(await ctl.webrtcConfig(r)).toEqual({
      server: 'wss://pbx.example.com:8443/sip-ws',
      extension: null,
      extension_secret: null,
      display_extension: null,
      webrtc_ready: false,
      provisioning: 'none',
      notice: null,
      ice_servers: DEFAULT_STUN_SERVERS,
    });
  });

  test('an endpoint that already carries WebRTC answers ready and touches nothing', async () => {
    mocked(dbm.getUserWebrtcCredentials).mockResolvedValue({ extension: '100' });
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({
      server: 'wss://10.0.0.5/sip-ws',
      extension: '100',
      extension_secret: 's3cret',
      webrtc_ready: true,
      provisioning: 'ready',
      notice: null,
    });
    expect(out.ice_servers).toEqual(DEFAULT_STUN_SERVERS);
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  test('a browser-only extension is provisioned by the first call and the answer says so', async () => {
    mocked(dbm.getUserWebrtcCredentials).mockResolvedValue({ extension: '100' });
    mocked(liveEndpointDetail).mockResolvedValueOnce({ ...PLAIN_DETAIL }).mockResolvedValue({ ...READY_DETAIL });
    mocked(endpointContacts).mockResolvedValue([WS_CONTACT]);
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: true, provisioning: 'provisioned', notice: null, extension: '100', extension_secret: 's3cret' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('100', true, null, { fixCodecs: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith(null);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('100', 'yes');
  });

  test('a stored URL wins', async () => {
    settings.WEBRTC_PBX_SERVER = 'wss://sip.example.com/custom';
    mocked(dbm.getUserWebrtcCredentials).mockResolvedValue({ extension: null });
    expect((await ctl.webrtcConfig(req())).server).toBe('wss://sip.example.com/custom');
  });

  // ---- every other outcome: asserted on notice.code, never on message prose ----
  const plain = () => {
    mocked(dbm.getUserWebrtcCredentials).mockResolvedValue({ extension: '100' });
    mocked(liveEndpointDetail).mockResolvedValue({ ...PLAIN_DETAIL });
  };

  test('a desk phone registered: the browser gets the sidecar', async () => {
    mocked(dbm.getUserWebrtcCredentials).mockResolvedValue({ extension: '2' });
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext.endsWith('w') ? SIDECAR_DETAIL : PLAIN_DETAIL) }));
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE_OF_2]);
    const out = await ctl.webrtcConfig(req());
    expect(out).toEqual({
      server: 'wss://10.0.0.5/sip-ws',
      extension: '2w',
      extension_secret: expect.stringMatching(/^[A-Za-z0-9]{24}$/),
      display_extension: '2',
      webrtc_ready: true,
      provisioning: 'sidecar',
      notice: null,
      ice_servers: DEFAULT_STUN_SERVERS,
    });
    // The shared endpoint itself is never written, and no full Apply Config runs.
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('2', 'sidecar');
    expect(writes()[0]).toEqual(['Command', { Command: 'pjsip reload' }, 15]);
    expect(astdb.get('AMPUSER/2/device')).toBe('2&2w');
  });

  test('a sidecar reload failure is a failure', async () => {
    mocked(dbm.getUserWebrtcCredentials).mockResolvedValue({ extension: '2' });
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext.endsWith('w') ? SIDECAR_DETAIL : PLAIN_DETAIL) }));
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE_OF_2]);
    const refused = { response: { Response: 'Error', Message: 'Command failed' }, events: [] };
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) =>
      name === 'Command' ? refused : fakeAmi(name, params),
    );
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'failed', notice: { code: 'webrtc.provisionFailed' } });
    // A failed outcome carries no sidecar secret, so the browser is not handed one: the answer
    // keeps the main extension and names no display extension.
    expect(out).toMatchObject({ extension: '2', extension_secret: 's3cret', display_extension: null });
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('the registered devices are unknown: unknown, nothing written', async () => {
    plain();
    mocked(endpointContacts).mockResolvedValue(null);
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'unknown', notice: { code: 'webrtc.unknown' } });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('nothing known at all: unknown, nothing written', async () => {
    plain();
    mocked(liveEndpointDetail).mockResolvedValue(null);
    mocked(dbm.getExtensionSipProfile).mockResolvedValue(null);
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'unknown', notice: { code: 'webrtc.unknown' } });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('no SIP account in the PBX: blocked, nothing written', async () => {
    plain();
    mocked(liveEndpointDetail).mockResolvedValue(null);
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({});
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'blocked', notice: { code: 'webrtc.unknown' } });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('AMI unavailable: the database profile decides, and unknown devices are not written for', async () => {
    plain();
    mocked(liveEndpointDetail).mockResolvedValue(null);
    mocked(endpointContacts).mockResolvedValue(null);
    const unknown = await ctl.webrtcConfig(req());
    expect(unknown).toMatchObject({ webrtc_ready: false, provisioning: 'unknown', notice: { code: 'webrtc.unknown' } });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE, dtls_auto_generate_cert: 'yes' });
    const ready = await ctl.webrtcConfig(req());
    expect(ready).toMatchObject({ webrtc_ready: true, provisioning: 'ready', notice: null });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('automatic provisioning off by the setting: disabled, nothing written', async () => {
    plain();
    settings.WEBRTC_AUTO_PROVISION = 'false';
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'disabled', notice: { code: 'webrtc.autoDisabled' } });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('the switch does not change the readiness answer: a ready endpoint still answers ready', async () => {
    mocked(dbm.getUserWebrtcCredentials).mockResolvedValue({ extension: '100' });
    settings.WEBRTC_AUTO_PROVISION = 'false';
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: true, provisioning: 'ready', notice: null });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('automatic provisioning off by the environment variable: disabled, nothing written', async () => {
    plain();
    process.env.WEBRTC_AUTO_PROVISION = 'no';
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'disabled', notice: { code: 'webrtc.autoDisabled' } });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('shadow mode: blocked, nothing written', async () => {
    plain();
    process.env.OPDESK_SHADOW = '1';
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'blocked', notice: { code: 'webrtc.shadow' } });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('a denied write: failed with the sanitized reason, no reload, the flag untouched, one error line', async () => {
    plain();
    const errors = jest.spyOn(getLogger('services.webrtc_readiness'), 'error');
    const denied = "UPDATE command denied to user 'opdesk'@'localhost' for table 'asterisk'.'sip'";
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: denied });
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'failed', notice: { code: 'webrtc.provisionFailed', detail: denied } });
    expect(out.notice?.detail).toContain('command denied');
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledTimes(1);
  });

  test('a failed apply: failed with the apply error in the notice; the flag follows the successful write', async () => {
    plain();
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'Reloading failed' });
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'failed', notice: { code: 'webrtc.provisionFailed' } });
    expect(out.notice?.detail).toContain('Reloading failed');
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('100', 'yes');
  });

  test('applied but not live yet: pending_apply', async () => {
    plain();
    mocked(liveEndpointDetail).mockResolvedValueOnce({ ...PLAIN_DETAIL }).mockResolvedValueOnce({ ...PLAIN_DETAIL });
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'pending_apply', notice: { code: 'webrtc.pendingApply' } });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
  });

  test('the retry memory at the route: a failed attempt is not repeated until the memory is reset', async () => {
    plain();
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({
      ok: false,
      error: "UPDATE command denied to user 'opdesk'@'localhost' for table 'asterisk'.'sip'",
    });
    const first = await ctl.webrtcConfig(req());
    expect(first).toMatchObject({ provisioning: 'failed', notice: { code: 'webrtc.provisionFailed' } });
    const second = await ctl.webrtcConfig(req());
    expect(second).toMatchObject({ provisioning: 'failed', notice: { code: 'webrtc.provisionFailed' } });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    resetProvisioningState();
    await ctl.webrtcConfig(req());
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(2);
  });

  test('a readiness check that throws answers unknown instead of failing the request', async () => {
    plain();
    mocked(endpointContacts).mockRejectedValue(new Error('AMI socket hung up'));
    const out = await ctl.webrtcConfig(req());
    expect(out).toMatchObject({
      server: 'wss://10.0.0.5/sip-ws',
      extension: '100',
      extension_secret: 's3cret',
      webrtc_ready: false,
      provisioning: 'unknown',
      notice: { code: 'webrtc.unknown' },
    });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });
});

describe('/api/me/sip-password', () => {
  const call = (body: unknown, principal: unknown = AGENT) => ctl.changeMySipPassword(req({ body, principal }));

  test('changes the secret and reloads SIP', async () => {
    expect(await call({ current_password: 'pw', new_password: 'abc12345' })).toEqual({
      data: { message: 'SIP password changed. Sign your phones in again.' },
    });
    expect(dbm.setExtensionSecretInPbx).toHaveBeenCalledWith('100', 'abc12345');
    expect(reloadAsteriskSipDetail).toHaveBeenCalled();
  });

  test('while calls are up the password is saved and the put-off apply is what the user is told', async () => {
    mocked(reloadAsteriskSipDetail).mockResolvedValueOnce({ ok: false, error: 'calls are active', deferred: true });
    const err = await call({ current_password: 'pw', new_password: 'abc12345' }).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.message).toBe('put off until the line is free');
    expect(dbm.setExtensionSecretInPbx).toHaveBeenCalledWith('100', 'abc12345');
  });

  test.each([
    [{ current_password: 'wrong', new_password: 'abc12345' }, AGENT, 'Current password is incorrect'],
    [{ current_password: 'pw', new_password: 'abc12345' }, { ...AGENT, extension: null }, 'You have no extension'],
    [{ current_password: 'pw', new_password: 'abcdefgh' }, AGENT, /^The SIP password needs/],
    [{ current_password: 'pw', new_password: 'abc 12345' }, AGENT, /^The SIP password needs/],
    [{ current_password: 'pw', new_password: 'a1' }, AGENT, /^The SIP password needs/],
  ])('%j -> 400', async (body, principal, message) => {
    const err = await call(body, principal).catch((e) => e);
    expect(err.status).toBe(400);
    expect(err.message).toMatch(message);
    expect(dbm.setExtensionSecretInPbx).not.toHaveBeenCalled();
  });
});

describe('mobile setup', () => {
  test('own: enveloped; a DTLS extension gets the full WebRTC account', async () => {
    mocked(publicHost).mockResolvedValue('pbx.example.com');
    process.env.OPDESK_DOMAIN = 'pbx.example.com';
    expect(await ctl.myMobileSetup(req())).toEqual({
      data: {
        extension: '100',
        display_name: 'Ann',
        password: 's3cret',
        host: 'pbx.example.com',
        verify_tls: true,
        account: {
          name: 'OpDesk 100',
          uri: '100@pbx.example.com',
          password: 's3cret',
          display_name: 'Ann',
          auth_user: '100',
          transport: 'wss',
          server_url: 'wss://pbx.example.com/sip-ws',
          media_enc: 'dtls_srtp',
          ice_enabled: true,
          stun_server: 'stun:stun.l.google.com:19302',
          verify_tls: true,
        },
      },
    });
  });

  test('no domain: WSS on the request host and port, self-signed so verify_tls false', async () => {
    process.env.NGINX_HTTPS_PORT = '8443';
    mocked(dbm.getUserById).mockResolvedValue({ ...USER_ROW, name: null });
    const out = (await ctl.userMobileSetup(req({ params: { user_id: '7' } }))) as { data: Record<string, unknown> };
    expect(out.data).toMatchObject({ host: '10.0.0.5', display_name: 'PBX Ann', verify_tls: false });
    expect(out.data.account).toMatchObject({
      uri: '100@10.0.0.5',
      display_name: 'PBX Ann',
      transport: 'wss',
      server_url: 'wss://10.0.0.5:8443/sip-ws',
      verify_tls: false,
    });
  });

  test('an SDES extension gets TLS on 5061 with SRTP, ICE off and no STUN', async () => {
    settings.OPDESK_DOMAIN = 'pbx.example.com';
    settings.SIP_TLS_ENABLED = 'true';
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE, media_encryption: 'sdes', icesupport: 'no' });
    const out = (await ctl.myMobileSetup(req())) as { data: { account: Record<string, unknown> } };
    expect(out.data.account).toEqual({
      name: 'OpDesk 100',
      uri: '100@pbx.example.com:5061',
      password: 's3cret',
      display_name: 'Ann',
      auth_user: '100',
      transport: 'tls',
      media_enc: 'sdes',
      ice_enabled: false,
      verify_tls: true,
    });
  });

  test('a plain extension with no public SIP transport falls back to UDP, unencrypted', async () => {
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE, media_encryption: 'no', icesupport: 'no' });
    const out = (await ctl.myMobileSetup(req())) as { data: { account: Record<string, unknown> } };
    expect(out.data.account).toMatchObject({ uri: '100@10.0.0.5', transport: 'udp', media_enc: 'none', ice_enabled: false });
    expect(out.data.account).not.toHaveProperty('server_url');
  });

  test('a configured TURN server and a separate auth user are carried', async () => {
    settings.WEBRTC_TURN_URL = 'turn:turn.example.com:3478';
    settings.WEBRTC_TURN_USER = 'medut';
    settings.WEBRTC_TURN_PASS = 'tp';
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE, username: 'auth-100' });
    const out = (await ctl.myMobileSetup(req())) as { data: { account: Record<string, unknown> } };
    expect(out.data.account).toMatchObject({
      auth_user: 'auth-100',
      turn_server: 'turn:turn.example.com:3478',
      turn_user: 'medut',
      turn_pass: 'tp',
    });
    expect(out.data.account).not.toHaveProperty('stun_server'); // only TURN configured
  });

  test('404s', async () => {
    mocked(dbm.getUserById).mockResolvedValueOnce({ ...USER_ROW, extension: '' });
    await expect(ctl.myMobileSetup(req())).rejects.toMatchObject({ status: 404, message: 'This user has no extension' });
    mocked(dbm.getUserById).mockResolvedValueOnce(null);
    await expect(ctl.userMobileSetup(req({ params: { user_id: '3' } }))).rejects.toMatchObject({ status: 404, message: 'User not found' });
  });
});

describe('/api/extension-config', () => {
  test('a DTLS extension gets the WSS transport through /sip-ws', async () => {
    process.env.NGINX_HTTPS_PORT = '8443';
    const out = await ctl.extensionConfig(req());
    expect(out).toEqual({
      extension: '100',
      auth_username: '100',
      secret: 's3cret',
      display_name: 'Ann',
      domain: '10.0.0.5',
      transports: [{ type: 'wss', uri: 'wss://10.0.0.5:8443/sip-ws', host: '10.0.0.5', port: 8443, path: '/sip-ws' }],
      media: { encryption: 'dtls', ice: true, avpf: true, rtcp_mux: true, codecs: ['opus', 'ulaw'] },
      ice_servers: DEFAULT_STUN_SERVERS,
    });
  });

  test('domain from settings; transports=all lists TLS and (when public) TCP/UDP', async () => {
    settings.OPDESK_DOMAIN = 'pbx.example.com';
    settings.SIP_TLS_ENABLED = 'true';
    settings.SIP_UDP_TCP_PUBLIC = 'yes';
    const all = await ctl.extensionConfig(req({ query: { transports: 'all' } }));
    expect(all.domain).toBe('pbx.example.com');
    expect(all.transports.map((t) => t.type)).toEqual(['wss', 'tls', 'tcp', 'udp']);
    expect(all.transports[1]).toEqual({ type: 'tls', uri: 'sip:pbx.example.com:5061;transport=tls', host: 'pbx.example.com', port: 5061, path: null });
    // A plain (non-DTLS) extension with no explicit transport gets the SIP transports only.
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE, media_encryption: 'no', allow: '' });
    const active = await ctl.extensionConfig(req());
    expect(active.transports.map((t) => t.type)).toEqual(['tls', 'tcp', 'udp']);
    expect(active.media?.codecs).toEqual(['alaw', 'ulaw']);
  });

  test('an explicit PJSIP transport wins', async () => {
    settings.SIP_TLS_ENABLED = 'true';
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE, transport: '0.0.0.0-tls' });
    expect((await ctl.extensionConfig(req())).transports.map((t) => t.type)).toEqual(['tls']);
    expect(pjsipTransportType('transport-ws')).toBe('wss');
    expect(pjsipTransportType('weird')).toBeNull();
  });

  test('configured STUN/TURN replace the default', async () => {
    settings.WEBRTC_STUN_URL = 'stun:stun.example.com';
    settings.WEBRTC_TURN_URL = 'turn:turn.example.com';
    settings.WEBRTC_TURN_USER = 'u';
    expect((await ctl.extensionConfig(req())).ice_servers).toEqual([
      { urls: 'stun:stun.example.com', username: null, credential: null },
      { urls: 'turn:turn.example.com', username: 'u', credential: null },
    ]);
  });

  test('no extension: 200 with null credentials', async () => {
    mocked(dbm.getUserById).mockResolvedValue({ ...USER_ROW, extension: null });
    const out = await ctl.extensionConfig(req());
    expect(out).toMatchObject({ extension: null, auth_username: null, secret: null, transports: [], media: null, display_name: 'Ann' });
  });

  test.each([
    ['the PBX has no account', {}],
    ['the account has no secret', { username: '100' }],
    ['the PBX could not be read', null],
  ])('503 extension_config.unavailable when %s', async (_why, profile) => {
    mocked(dbm.getExtensionSipProfile).mockResolvedValue(profile);
    await expect(ctl.extensionConfig(req())).rejects.toMatchObject({ status: 503, detail: { code: 'extension_config.unavailable' } });
  });

  test('503 when the user row cannot be read', async () => {
    mocked(dbm.getUserById).mockResolvedValue(null);
    await expect(ctl.extensionConfig(req())).rejects.toMatchObject({ status: 503, detail: { code: 'extension_config.unavailable' } });
  });

  test('an unknown transports value is a validation error', async () => {
    await expect(ctl.extensionConfig(req({ query: { transports: 'some' } }))).rejects.toMatchObject({
      name: 'RequestValidationError',
      fields: [expect.objectContaining({ path: 'query.transports', code: 'literal_error' })],
    });
  });
});

describe('/api/extension-config/lookup', () => {
  const KEY = { id: null, username: 'apikey:crm', role: 'admin', api_key: true };
  const lookup = (body: unknown, query: Record<string, string> = {}) => ctl.extensionConfigLookup(req({ body, query, principal: KEY }));

  test('by username or by extension: the same answer as the own route', async () => {
    const own = await ctl.extensionConfig(req());
    expect(await lookup({ username: ' ann ' })).toEqual(own);
    expect(dbm.getUserByUsername).toHaveBeenCalledWith('ann');
    expect(await lookup({ extension: '100' })).toEqual(own);
    expect(dbm.getUserByExtension).toHaveBeenCalledWith('100');
  });

  test.each([[{}], [{ username: 'ann', extension: '100' }], [{ username: ' ' }], [{ username: 'ann', email: 'x' }]])(
    '%j is a validation error',
    async (body) => {
      await expect(lookup(body)).rejects.toMatchObject({ name: 'RequestValidationError' });
      expect(dbm.getUserByUsername).not.toHaveBeenCalled();
    },
  );

  test('unknown or inactive user: 404 extension_config.user_not_found', async () => {
    mocked(dbm.getUserByUsername).mockResolvedValueOnce(null).mockResolvedValueOnce({ ...USER_ROW, is_active: 0 });
    for (let i = 0; i < 2; i++) {
      await expect(lookup({ username: 'ann' })).rejects.toMatchObject({ status: 404, detail: { code: 'extension_config.user_not_found' } });
    }
  });

  test('a lookup that throws is a 503', async () => {
    mocked(dbm.getUserByExtension).mockRejectedValue(new Error('down'));
    await expect(lookup({ extension: '100' })).rejects.toMatchObject({ status: 503, detail: { code: 'extension_config.unavailable' } });
  });

  test('API key only, scope extension-config:read', () => {
    const proto = SoftphoneController.prototype as unknown as Record<string, object>;
    expect(Reflect.getMetadata(AUTH_POLICY, proto.extensionConfigLookup)).toEqual({ apiKey: 'extension-config:read' });
    expect(Reflect.getMetadata(AUTH_POLICY, proto.extensionConfig)).toBe('user');
  });
});

describe('extensions and WebRTC', () => {
  test('list: admin sees all, others their own and allowed', async () => {
    expect((await ctl.listExtensionsWebrtc(req({ principal: { role: 'admin' } }))).extensions).toHaveLength(2);
    expect((await ctl.listExtensionsWebrtc(req())).extensions.map((e) => e.extension)).toEqual(['100']);
  });

  test('credentials', async () => {
    expect(await ctl.extensionCredentials(req({ params: { extension: '100' } }))).toEqual({
      username: '100',
      password: 's3cret',
      name: 'PBX Ann',
      webrtc: 'yes',
      max_contacts: 2,
    });
    mocked(dbm.getExtensionSecretFromDb).mockResolvedValueOnce(null);
    mocked(dbm.getExtensionMaxContacts).mockResolvedValueOnce(null);
    expect(await ctl.extensionCredentials(req({ params: { extension: '555' } }))).toEqual({
      username: '555',
      password: '',
      name: '',
      webrtc: 'no',
      max_contacts: null,
    });
  });

  // ---- the manual toggle: the same tiers as the automatic path, extension 2 where a sidecar is involved ----
  const ADMIN = { ...AGENT, role: 'admin' };
  const toggle = (extension: string, enabled: boolean, principal: unknown = ADMIN) =>
    ctl.setExtensionWebrtc(req({ params: { extension }, body: { enabled }, principal }));
  /** Extension 100 as Asterisk shows a stock endpoint. */
  const plainEndpoint = () => mocked(liveEndpointDetail).mockResolvedValue({ ...PLAIN_DETAIL });
  /** Extension 2's live state: a plain main endpoint, a capable companion once it exists. */
  const sharedEndpoint = () => {
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext.endsWith('w') ? SIDECAR_DETAIL : PLAIN_DETAIL) }));
  };
  /** A sidecar of extension 2 in the temporary file, with its astdb keys, as enabling it leaves them. */
  const provisionedSidecar = async () => {
    sharedEndpoint();
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE_OF_2]);
    await toggle('2', true);
    expect(fs.readFileSync(confPath, 'utf8')).toContain('; 2w\n');
    jest.clearAllMocks();
    sharedEndpoint();
  };

  test('switch: own allowed, others 403, unknown 404', async () => {
    plainEndpoint(); // not capable yet: enabling writes
    expect(await toggle('100', true, AGENT)).toEqual({ ok: true, extension: '100' });
    // PROFILE's allow has opus, so no codec fix; the PBX setting is unset, so null.
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('100', true, null, { fixCodecs: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith(null);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('100', 'yes');
    await expect(toggle('101', true, AGENT)).rejects.toMatchObject({
      status: 403,
      message: 'Not allowed to change WebRTC for this extension',
    });
    const sup = { id: 9, role: 'supervisor', extension: '200', allowed_agent_extensions: ['101'] };
    mocked(dbm.deskHasExtension).mockResolvedValueOnce(false);
    await expect(toggle('101', false, sup)).rejects.toMatchObject({
      status: 404,
      message: 'Extension not found in users',
    });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
  });

  test('switch: a ready endpoint toggled on answers ok without any write', async () => {
    expect(await toggle('100', true, AGENT)).toEqual({ ok: true, extension: '100' });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    expect(fs.existsSync(confPath)).toBe(false);
  });

  test('switch: disable writes the plain profile and flips the flag to no', async () => {
    expect(await toggle('100', false, AGENT)).toEqual({ ok: true, extension: '100' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('100', false, null, { fixCodecs: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith(null);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('100', 'no');
    expect(dbm.getExtensionSipProfile).not.toHaveBeenCalled();
  });

  test('switch: the PBX setting names the flavour for both the write and the reload', async () => {
    settings.PBX = 'Issabel';
    plainEndpoint();
    await toggle('100', true, AGENT);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('100', true, 'Issabel', { fixCodecs: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith('Issabel');
  });

  test('switch: a denied write is 502 webrtc.provision_failed, with no reload and the flag untouched', async () => {
    plainEndpoint();
    const error = "UPDATE command denied to user 'opdesk'@'localhost' for table 'asterisk'.'sip'";
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error });
    const err = await toggle('100', true, AGENT).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.detail.code).toBe('webrtc.provision_failed');
    expect(err.detail.message).toContain('100');
    expect(err.detail.details.reason).toContain('command denied');
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
  });

  test('switch: a failed apply is 502 naming the apply command; the flag already follows the successful write', async () => {
    plainEndpoint();
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'reload failed' });
    const err = await toggle('100', true, AGENT).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.detail.code).toBe('webrtc.provision_failed');
    expect(err.message).toContain('fwconsole reload');
    expect(err.detail.details.reason).toContain('reload failed');
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('100', 'yes');
  });

  test('switch on with WebSocket-only contacts writes the endpoint itself, and no sidecar exists', async () => {
    plainEndpoint();
    mocked(liveEndpointDetail).mockResolvedValueOnce({ ...PLAIN_DETAIL }).mockResolvedValue({ ...READY_DETAIL });
    mocked(endpointContacts).mockResolvedValue([WS_CONTACT]);
    expect(await toggle('100', true, AGENT)).toEqual({ ok: true, extension: '100' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('100', true, null, { fixCodecs: false });
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('100', 'yes');
    expect(writes()).toEqual([]);
    expect(fs.existsSync(confPath)).toBe(false);
  });

  test('switch on with a desk phone registered: the sidecar is created and the shared endpoint is never written', async () => {
    sharedEndpoint();
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE_OF_2]);
    expect(await toggle('2', true)).toEqual({ ok: true, extension: '2' });
    expect(fs.readFileSync(confPath, 'utf8')).toContain('; 2w\n[2w]\n');
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('2', 'sidecar');
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  test('switch on with unknown devices also creates the sidecar: it cannot break the main endpoint', async () => {
    sharedEndpoint();
    mocked(endpointContacts).mockResolvedValue(null);
    expect(await toggle('2', true)).toEqual({ ok: true, extension: '2' });
    expect(fs.readFileSync(confPath, 'utf8')).toContain('; 2w\n');
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('2', 'sidecar');
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('switch off with a sidecar: the group goes, PJSIP reloads, the astdb keys go, the device list and the flag are restored', async () => {
    await provisionedSidecar();
    expect(await toggle('2', false)).toEqual({ ok: true, extension: '2' });
    expect(fs.readFileSync(confPath, 'utf8')).not.toContain('MytellDesk browser sidecar');
    expect(writes()).toEqual([
      ['Command', { Command: 'pjsip reload' }, 15],
      ['DBDelTree', { Family: 'DEVICE', Key: '2w' }],
      ['DBGet', { Family: 'AMPUSER', Key: '2/device' }],
      ['DBPut', { Family: 'AMPUSER', Key: '2/device', Val: '2' }],
    ]);
    expect(astdb.get('AMPUSER/2/device')).toBe('2');
    expect([...astdb.keys()].some((key) => key.startsWith('DEVICE/2w'))).toBe(false);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('2', 'no');
    // The main endpoint is not written on the way out either.
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  test('switch off with a sidecar whose astdb keys cannot be released is 502 webrtc.provision_failed', async () => {
    await provisionedSidecar();
    const refused = { response: { Response: 'Error', Message: 'Permission denied' }, events: [] };
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) =>
      name === 'DBDelTree' ? refused : fakeAmi(name, params),
    );
    const err = await toggle('2', false).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.detail.code).toBe('webrtc.provision_failed');
    expect(err.detail.message).toBe('The browser sidecar was removed, but incoming calls could not be taken off it.');
    expect(err.detail.details.reason).toBe('Permission denied');
    // The Desk's flag still says sidecar: the removal is not reported as done.
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
  });

  test('switch on with a sidecar whose reload fails is 502 webrtc.provision_failed', async () => {
    sharedEndpoint();
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE_OF_2]);
    const refused = { response: { Response: 'Error', Message: 'Command failed' }, events: [] };
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) =>
      name === 'Command' ? refused : fakeAmi(name, params),
    );
    const err = await toggle('2', true).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.detail.code).toBe('webrtc.provision_failed');
    expect(err.detail.message).toBe('The browser sidecar was written, but Asterisk did not load it.');
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
  });

  test('switch: a shadow instance answers 503 before any read or write', async () => {
    process.env.OPDESK_SHADOW = '1';
    await expect(toggle('100', true, AGENT)).rejects.toMatchObject({
      status: 503,
      message: 'WebRTC cannot be changed from a shadow instance',
    });
    expect(dbm.deskHasExtension).not.toHaveBeenCalled();
    expect(dbm.getExtensionSipProfile).not.toHaveBeenCalled();
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  test('switch: an apply put off because calls are up is 502 webrtc.busyLine that says so, on and off alike -- never an ok', async () => {
    plainEndpoint();
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'calls are active', deferred: true });
    // On: the write landed and the flag follows it; Asterisk does not have the change yet.
    const on = await toggle('100', true, AGENT).catch((e) => e);
    expect(on.status).toBe(502);
    expect(on.detail.code).toBe('webrtc.busyLine');
    expect(on.message).toBe('The WebRTC settings were saved. Calls are active on the PBX, so they are applied as soon as the line is free.');
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('100', true, null, { fixCodecs: false });
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('100', 'yes');
    // Off: the plain profile was saved, and is applied the same way once the line is free.
    const off = await toggle('100', false, AGENT).catch((e) => e);
    expect(off.status).toBe(502);
    expect(off.detail.code).toBe('webrtc.busyLine');
    expect(dbm.writeExtensionWebrtc).toHaveBeenLastCalledWith('100', false, null, { fixCodecs: false });
    expect(dbm.setUsersWebrtcFlag).toHaveBeenLastCalledWith('100', 'no');
  });

  test('switch off a chan_sip device: the companion endpoint goes, and the device\'s rows are never written', async () => {
    // A chan_sip device has no endpoint Asterisk shows; enabling WebRTC gave it the companion endpoint.
    mocked(dbm.getExtensionDeviceTech).mockResolvedValue('sip');
    const legacyEndpoint = () =>
      mocked(liveEndpointDetail).mockImplementation(async (ext: string) => (ext.endsWith('w') ? SIDECAR_DETAIL : null));
    legacyEndpoint();
    expect(await toggle('2', true)).toEqual({ ok: true, extension: '2' });
    expect(fs.readFileSync(confPath, 'utf8')).toContain('; 2w\n[2w]\n');
    jest.clearAllMocks();
    legacyEndpoint();
    expect(await toggle('2', false)).toEqual({ ok: true, extension: '2' });
    expect(fs.readFileSync(confPath, 'utf8')).not.toContain('MytellDesk browser sidecar');
    expect(writes()).toEqual([
      ['Command', { Command: 'pjsip reload' }, 15],
      ['DBDelTree', { Family: 'DEVICE', Key: '2w' }],
      ['DBGet', { Family: 'AMPUSER', Key: '2/device' }],
      ['DBPut', { Family: 'AMPUSER', Key: '2/device', Val: '2' }],
    ]);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('2', 'no');
    // Issabel's WebRTC-off rows would blank the device's codecs and pin it to UDP: never written.
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  // ---- multi-device: the max_contacts switch, which ends in an apply like the others ----
  const maxContacts = (extension: string, enabled: boolean, principal: unknown = ADMIN) =>
    ctl.setExtensionMaxContacts(req({ params: { extension }, body: { enabled }, principal }));

  test('max-contacts: the keyword is written without the db-manager\'s own reload, and the apply is the route\'s to judge', async () => {
    settings.PBX = 'Issabel';
    mocked(dbm.getExtensionMaxContacts).mockResolvedValue(1);
    expect(await maxContacts('100', true)).toEqual({ ok: true, extension: '100', max_contacts: 2 });
    expect(dbm.setExtensionMaxContacts).toHaveBeenCalledWith('100', 2, { pbx: 'Issabel', reload: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith('Issabel');
    // Disabling writes 1: the flavour is the setting's here too.
    jest.clearAllMocks();
    mocked(dbm.getExtensionMaxContacts).mockResolvedValue(2);
    expect(await maxContacts('100', false)).toEqual({ ok: true, extension: '100', max_contacts: 1 });
    expect(dbm.setExtensionMaxContacts).toHaveBeenCalledWith('100', 1, { pbx: 'Issabel', reload: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith('Issabel');
    // With no PBX setting, null: the dialplan service then takes the environment's flavour.
    jest.clearAllMocks();
    delete settings.PBX;
    expect(await maxContacts('100', false)).toEqual({ ok: true, extension: '100', max_contacts: 1 });
    expect(dbm.setExtensionMaxContacts).toHaveBeenCalledWith('100', 1, { pbx: null, reload: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith(null);
  });

  test('max-contacts: already at the target, or above 2 by hand: no write, no apply', async () => {
    mocked(dbm.getExtensionMaxContacts).mockResolvedValueOnce(2).mockResolvedValueOnce(5);
    expect(await maxContacts('100', true)).toEqual({ ok: true, extension: '100', max_contacts: 2 });
    expect(await maxContacts('100', true)).toEqual({ ok: true, extension: '100', max_contacts: 5 });
    expect(dbm.setExtensionMaxContacts).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  test('max-contacts: an apply put off because calls are up is 502 whose message says the change is applied once the line is free', async () => {
    mocked(dbm.getExtensionMaxContacts).mockResolvedValue(1);
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'calls are active', deferred: true });
    const err = await maxContacts('100', true).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.detail.code).toBe('config.max_contacts.update_failed');
    expect(err.message).toBe('put off until the line is free');
    expect(dbm.setExtensionMaxContacts).toHaveBeenCalledTimes(1);
  });

  test('max-contacts: a failed apply is 502 naming the apply command', async () => {
    mocked(dbm.getExtensionMaxContacts).mockResolvedValue(1);
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'reload failed' });
    const err = await maxContacts('100', true).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.message).toBe("The device limit was saved, but the PBX did not apply it. Run 'fwconsole reload'.");
  });

  test('max-contacts: a refused write is 502 and nothing is applied', async () => {
    mocked(dbm.getExtensionMaxContacts).mockResolvedValue(1);
    mocked(dbm.setExtensionMaxContacts).mockResolvedValueOnce(false);
    const err = await maxContacts('100', true).catch((e) => e);
    expect(err.status).toBe(502);
    expect(err.message).toBe('Could not update the extension in the PBX');
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  test('max-contacts: a foreign extension is 403, an unreadable PBX database 503, and neither writes nor applies', async () => {
    await expect(maxContacts('101', true, AGENT)).rejects.toMatchObject({ status: 403 });
    mocked(dbm.getExtensionMaxContacts).mockResolvedValueOnce(null);
    await expect(maxContacts('100', true)).rejects.toMatchObject({ status: 503 });
    expect(dbm.setExtensionMaxContacts).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });
});
