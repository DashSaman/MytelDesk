/**
 * services/webrtc-readiness: the readiness helpers (pure), the provisioning (strict write, the
 * Desk flag, one apply) and the ensureExtensionWebrtc orchestration, over mocked db-manager,
 * dialplan and sip-push modules. No AMI, no database, no host command.
 *
 * The certificate the tests need is a file in a fresh temp directory: nothing here relies on
 * a path of the machine the suite runs on. Issabel's SIP transports file is not a file at all:
 * fs.readFileSync answers a text for that one path (missing, unless a test sets one) and reads
 * everything else for real.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const settings: Record<string, string> = {};
/** The service's monotonic clock, under the tests' control (the retry window). */
let now = 1000;

// fs.readFileSync is the service's one way to the SIP transports file. The service gets its own
// copy of the fs namespace (esModuleInterop), so a spy on this file's copy would not reach it:
// the module is mocked, and everything but that one file is read for real.
jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  const read = actual.readFileSync as unknown as (file: unknown, options?: unknown) => string | Buffer;
  return { ...actual, readFileSync: jest.fn((file: unknown, options?: unknown) => read(file, options)) };
});
jest.mock('../src/db/db-manager', () => ({
  getSetting: jest.fn(async (key: string, fallback: string | null = null) => (key in settings ? settings[key] : fallback)),
  getExtensionSipProfile: jest.fn(),
  getPbxDefaultCodecs: jest.fn(),
  writeExtensionWebrtc: jest.fn(),
  setUsersWebrtcFlag: jest.fn(),
  insertAuditLog: jest.fn(),
  getExtensionDialContext: jest.fn(),
  getExtensionsWithWebrtcFromUsers: jest.fn(),
  getExtensionDeviceTech: jest.fn(),
  ISSABEL_DTLS_CERTIFICATE: '/etc/asterisk/keys/asterisk.pem',
}));
jest.mock('../src/services/dialplan', () => ({ reloadAsteriskSipDetail: jest.fn(), pbxApplyCommand: jest.fn(() => 'fwconsole reload') }));
jest.mock('../src/services/sip-push', () => ({ liveEndpointDetail: jest.fn(), endpointContacts: jest.fn(), amiAction: jest.fn() }));
// core/audit, which the service loads for its audit row, imports principalOf.
jest.mock('../src/core/security', () => ({ principalOf: () => null }));
jest.mock('../src/core/py', () => ({ ...jest.requireActual('../src/core/py'), monotonic: () => now }));

import { getLogger, setLogLevel } from '../src/core/logger';
import * as dbm from '../src/db/db-manager';
import { reloadAsteriskSipDetail } from '../src/services/dialplan';
import { amiAction, endpointContacts, liveEndpointDetail } from '../src/services/sip-push';
import * as readiness from '../src/services/webrtc-readiness';
import * as sidecar from '../src/services/webrtc-sidecar';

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
/** The codec list the Desk writes for that Asterisk: wideband first. */
const WIDE = 'opus,g722,ulaw,alaw';
/** The AMI calls that change anything: every call but the two read-only listings. */
const writes = () =>
  (amiAction as jest.Mock).mock.calls.filter((c) => !(c[0] === 'Command' && READ_COMMANDS.includes(String(c[1]?.Command))));
/** The real fs.readFileSync, for every file but the transports file. */
const realReadFileSync: (...args: unknown[]) => unknown = jest.requireActual('fs').readFileSync;
const EXT = '100';
const PEM = '/etc/asterisk/keys/asterisk.pem';
/** The verified WebSocket contact of a SIP.js browser. */
const WS_URI = 'sip:jesd58h7@127.0.0.1:39480;transport=ws;x-ast-orig-host=6as8g8oscmdr.invalid:0';
const PN_URI = 'sip:100@10.0.0.9:5060;transport=tcp;pn-provider=fcm;pn-prid=tok%3A1;pn-param=proj';
const DESK_URI = 'sip:100@10.0.0.9:5060;transport=udp';
const DENIED = "UPDATE command denied to user 'opdesk'@'localhost' for table 'asterisk'.'sip'";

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

// The EndpointDetail of AMI PJSIPShowEndpoint, as Asterisk 20 on Issabel answers it.
const LIVE_READY: Record<string, string> = {
  ObjectName: EXT,
  MediaEncryption: 'dtls',
  IceSupport: 'true',
  UseAvpf: 'true',
  RtcpMux: 'true',
  DtlsCertFile: PEM,
  DtlsAutoGenerateCert: 'No',
  Transport: '',
  Allow: '(ulaw|alaw|gsm|opus|g729)',
};
const LIVE_PLAIN: Record<string, string> = {
  ObjectName: EXT,
  MediaEncryption: 'no',
  IceSupport: 'false',
  UseAvpf: 'false',
  RtcpMux: 'false',
  DtlsCertFile: '',
  DtlsAutoGenerateCert: 'No',
  Transport: 'transport-udp',
  Allow: '(ulaw|alaw|gsm)',
};
const PROFILE_READY: Record<string, string> = {
  secret: 's3cret',
  media_encryption: 'dtls',
  ice_support: 'yes',
  use_avpf: 'yes',
  rtcp_mux: 'yes',
  dtls_auto_generate_cert: 'yes',
  allow: 'opus,ulaw',
};
const PROFILE_PLAIN: Record<string, string> = {
  secret: 's3cret',
  media_encryption: 'no',
  ice_support: 'no',
  use_avpf: 'no',
  rtcp_mux: 'no',
  allow: 'ulaw,alaw',
  transport: 'transport-udp',
};
const contact = (uri: string, user_agent = '') => ({ id: uri, uri, user_agent, expires: 600 });

/**
 * Issabel's SIP transports file as the live test of 2026-12-02 found it on the owner's server:
 * the file the installer's check_webrtc_transport reads first for the browser phone's
 * WebSocket transport.
 */
const ISSABEL_TRANSPORTS = [
  '[transport-udp]',
  'type=transport',
  'protocol=udp',
  'bind=0.0.0.0',
  '; the browser phone registers over these two',
  '[transport-ws]',
  'protocol=ws',
  'bind=0.0.0.0',
  '[transport-wss]',
  'protocol=wss',
  'bind=0.0.0.0',
  '',
].join('\n');
const ISSABEL_PROTOCOLS = { 'transport-udp': 'udp', 'transport-ws': 'ws', 'transport-wss': 'wss' };
/** Issabel's SIP transports file as a test sets it: its text, or missing (null). */
let transportsFile: string | null = null;

const ENV_KEYS = ['OPDESK_SHADOW', 'WEBRTC_AUTO_PROVISION'];
const savedEnv: Record<string, string | undefined> = {};
let tmpDir = '';
let certFile = '';
/** The Desk's sidecar block: a file of the temp directory, never the real path. */
let confPath = '';

beforeAll(() => {
  setLogLevel('CRITICAL');
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opdesk-webrtc-readiness-'));
  certFile = path.join(tmpDir, 'asterisk.pem');
  fs.writeFileSync(certFile, 'not a real certificate: only that it is readable matters here\n');
  confPath = path.join(tmpDir, 'pjsip_custom.conf');
  process.env.OPDESK_PJSIP_CUSTOM_CONF = confPath;
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k] as string;
  }
  delete process.env.OPDESK_PJSIP_CUSTOM_CONF;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  readiness.resetProvisioningState();
  jest.clearAllMocks();
  now = 1000;
  for (const k of ENV_KEYS) delete process.env[k];
  for (const k of Object.keys(settings)) delete settings[k];
  // No sidecar block and an empty astdb.
  fs.rmSync(confPath, { force: true, recursive: true });
  astdb.clear();
  mocked(amiAction).mockImplementation(fakeAmi);
  mocked(dbm.getExtensionDialContext).mockResolvedValue({ context: 'from-internal', mailboxes: `${EXT}@device` });
  mocked(dbm.getExtensionsWithWebrtcFromUsers).mockResolvedValue([{ extension: EXT, name: 'Ann', webrtc: 'no' }]);
  // A PJSIP device unless a test says chan_sip (no device row answers null, like an outage).
  mocked(dbm.getExtensionDeviceTech).mockResolvedValue('pjsip');
  // A plain live endpoint with no contacts: the starting point of every provisioning path.
  mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_PLAIN });
  mocked(endpointContacts).mockResolvedValue([]);
  mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: true, error: null });
  mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: true });
  mocked(dbm.setUsersWebrtcFlag).mockResolvedValue(true);
  mocked(dbm.insertAuditLog).mockResolvedValue(true);
  mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE_PLAIN });
  mocked(dbm.getPbxDefaultCodecs).mockResolvedValue(['ulaw', 'alaw']);
  // No SIP transports file unless a test sets one: the transport is not judged, as before it was.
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

afterEach(() => jest.restoreAllMocks());

/** The service's error logger, spied on: one error line per failure, none otherwise. */
function errorLines(): jest.SpyInstance {
  return jest.spyOn(getLogger('services.webrtc_readiness'), 'error');
}

// ---------------------------------------------------------------------------

describe('readiness helpers', () => {
  test('readinessFromLiveDetail reads the values verified live on Asterisk 20, and they are ready', () => {
    const facts = readiness.readinessFromLiveDetail({ ...LIVE_READY, DtlsCertFile: certFile });
    expect(facts).toEqual({
      media_encryption: 'dtls',
      ice: true,
      avpf: true,
      rtcp_mux: true,
      certificate: true,
      codecs: ['ulaw', 'alaw', 'gsm', 'opus', 'g729'],
      transport: '',
    });
    expect(readiness.isWebRTCReady(facts)).toBe(true);
    // The endpoint's transport option: empty when it names none (Asterisk follows each contact's own).
    expect(readiness.readinessFromLiveDetail({ ...LIVE_READY, Transport: ' transport-udp ' }).transport).toBe('transport-udp');
    expect(readiness.readinessFromLiveDetail(null).transport).toBe('');
  });

  test('the certificate: a generated one needs no file, a configured one has to be readable', () => {
    expect(readiness.certificateUsable('', 'Yes')).toBe(true);
    expect(readiness.certificateUsable(certFile, 'No')).toBe(true);
    expect(readiness.certificateUsable(certFile, undefined)).toBe(true);
    expect(readiness.readinessFromLiveDetail({ ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'Yes' }).certificate).toBe(true);
    expect(readiness.readinessFromLiveDetail({ ...LIVE_READY, DtlsCertFile: path.join(tmpDir, 'missing.pem') })).toMatchObject({
      certificate: false,
    });
    expect(readiness.readinessFromLiveDetail({ ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'No' })).toMatchObject({
      certificate: false,
    });
  });

  test('spellings are case-insensitive: DTLS, True and Yes are ready', () => {
    const odd = readiness.readinessFromLiveDetail({
      MediaEncryption: 'DTLS',
      IceSupport: 'True',
      UseAvpf: 'Yes',
      RtcpMux: 'TRUE',
      DtlsCertFile: '',
      DtlsAutoGenerateCert: 'yes',
    });
    expect(readiness.isWebRTCReady(odd)).toBe(true);
    expect(readiness.isWebRTCReady(readiness.readinessFromLiveDetail(LIVE_PLAIN))).toBe(false);
    expect(readiness.isWebRTCReady(readiness.readinessFromLiveDetail(null))).toBe(false);
  });

  test.each([
    ['without DTLS media encryption', { media_encryption: 'no' }],
    ['without ICE', { ice: false }],
    ['without AVPF', { avpf: false }],
    ['without rtcp-mux', { rtcp_mux: false }],
    ['without a usable certificate', { certificate: false }],
  ])('an endpoint is not ready %s', (_why, over) => {
    const facts = { media_encryption: 'dtls', ice: true, avpf: true, rtcp_mux: true, certificate: true, codecs: ['opus'], transport: '', ...over };
    expect(readiness.isWebRTCReady(facts)).toBe(false);
  });

  test('the transport: WebRTC media behind a non-WebSocket transport is not ready once the protocol is known', () => {
    const pinned = readiness.readinessFromLiveDetail({ ...LIVE_READY, DtlsCertFile: certFile, Transport: 'transport-udp' });
    expect(readiness.isWebRTCReady(pinned)).toBe(true); // no protocols read: the answer there was before
    expect(readiness.isWebRTCReady(pinned, ISSABEL_PROTOCOLS)).toBe(false);
    const withTransport = (transport: string) => readiness.readinessFromLiveDetail({ ...LIVE_READY, DtlsCertFile: certFile, Transport: transport });
    expect(readiness.isWebRTCReady(withTransport(''), ISSABEL_PROTOCOLS)).toBe(true);
    expect(readiness.isWebRTCReady(withTransport('transport-wss'), ISSABEL_PROTOCOLS)).toBe(true);
    expect(readiness.isWebRTCReady(withTransport('transport-xyz'), ISSABEL_PROTOCOLS)).toBe(true); // the file does not list it
    // The database profile is judged by the same rule, on its transport row.
    expect(readiness.isWebRTCReady(readiness.readinessFromProfile({ ...PROFILE_READY, transport: 'transport-udp' }), ISSABEL_PROTOCOLS)).toBe(false);
    expect(readiness.isWebRTCReady(readiness.readinessFromProfile({ ...PROFILE_READY, transport: 'transport-ws' }), ISSABEL_PROTOCOLS)).toBe(true);
  });

  test('parseTransportProtocols: Issabel\'s transports file as "transport name -> protocol"', () => {
    expect(readiness.parseTransportProtocols(ISSABEL_TRANSPORTS)).toEqual(ISSABEL_PROTOCOLS);
  });

  test('parseTransportProtocols: comments, blank lines, spaces and case; a section without a protocol is absent', () => {
    const text = [
      '; written by Issabel',
      '   ; protocol=tcp',
      'Protocol = ws',
      '',
      '  [ Transport-UDP ]  ',
      'type = transport',
      ' Protocol = UDP ; the desk phones',
      'bind=0.0.0.0',
      '',
      '[transport-tcp]',
      'type=transport',
      '   ',
      '[transport-wss]',
      'PROTOCOL = WSS',
      '#include other.conf',
      '[transport-none]',
      'type=transport',
      'bind=0.0.0.0',
      '[transport-empty]',
      'protocol=',
    ].join('\r\n');
    expect(readiness.parseTransportProtocols(text)).toEqual({ 'transport-udp': 'udp', 'transport-wss': 'wss' });
    expect(readiness.parseTransportProtocols('')).toEqual({});
    expect(readiness.parseTransportProtocols('; nothing but a comment\n\n')).toEqual({});
  });

  test('transportUsable: no transport or a WebSocket one is usable, another known protocol is not, an unknown name changes nothing', () => {
    const known = { ...ISSABEL_PROTOCOLS, 'transport-tcp': 'tcp', 'transport-tls': 'tls', 'transport-tcpd': 'tcpd', 'transport-udptl': 'udptl' };
    expect(readiness.transportUsable('', known)).toBe(true);
    expect(readiness.transportUsable('   ', known)).toBe(true);
    for (const name of ['transport-ws', 'transport-wss', ' Transport-WSS ']) expect(readiness.transportUsable(name, known)).toBe(true);
    for (const name of ['transport-udp', 'transport-tcp', 'transport-tls', 'transport-tcpd', 'transport-udptl']) {
      expect(readiness.transportUsable(name, known)).toBe(false);
    }
    expect(readiness.transportUsable('transport-xyz', known)).toBe(true);
    expect(readiness.transportUsable('transport-udp', {})).toBe(true); // nothing was read that could judge it
  });

  test('loadTransportProtocols: read again on every call; a missing or unreadable file is an empty map and ONE debug line', () => {
    expect(readiness.TRANSPORT_CONFIGURATION).toBe('/etc/asterisk/pjsip_transport_additional.conf');
    const file = path.join(tmpDir, 'pjsip_transport_additional.conf');
    const debug = jest.spyOn(getLogger('services.webrtc_readiness'), 'debug');
    // Missing (twice: one line for the process), and a path that is not a file at all.
    expect(readiness.loadTransportProtocols(file)).toEqual({});
    expect(readiness.loadTransportProtocols(file)).toEqual({});
    expect(readiness.loadTransportProtocols(tmpDir)).toEqual({});
    expect(debug).toHaveBeenCalledTimes(1);
    // An empty file is no error: there is simply nothing named.
    fs.writeFileSync(file, '');
    expect(readiness.loadTransportProtocols(file)).toEqual({});
    expect(debug).toHaveBeenCalledTimes(1);
    // Nothing is cached: what the administrator changed is seen at once.
    fs.writeFileSync(file, ISSABEL_TRANSPORTS);
    expect(readiness.loadTransportProtocols(file)).toEqual(ISSABEL_PROTOCOLS);
    fs.writeFileSync(file, '[transport-ws]\nprotocol=ws\n');
    expect(readiness.loadTransportProtocols(file)).toEqual({ 'transport-ws': 'ws' });
    expect(debug).toHaveBeenCalledTimes(1);
    // Without a path it is Issabel's file the service reads the protocols from.
    transportsFile = ISSABEL_TRANSPORTS;
    expect(readiness.loadTransportProtocols()).toEqual(ISSABEL_PROTOCOLS);
    transportsFile = null;
    expect(readiness.loadTransportProtocols()).toEqual({});
  });

  test('dtlsMedia: null without facts, else whether the endpoint requires DTLS media', () => {
    expect(readiness.dtlsMedia(null)).toBeNull();
    expect(readiness.dtlsMedia(undefined)).toBeNull();
    expect(readiness.dtlsMedia(readiness.readinessFromLiveDetail({ ...LIVE_READY, DtlsCertFile: certFile }))).toBe(true);
    // The transport, the certificate and the rest decide nothing here: the media alone breaks a desk phone.
    expect(readiness.dtlsMedia(readiness.readinessFromLiveDetail({ ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'No', Transport: 'transport-udp' }))).toBe(true);
    expect(readiness.dtlsMedia(readiness.readinessFromLiveDetail(LIVE_PLAIN))).toBe(false);
  });

  test('readinessFromProfile reads the Issabel and the FreePBX spelling of the keywords', () => {
    const issabel = readiness.readinessFromProfile({ ...PROFILE_READY, dtls_auto_generate_cert: 'yes' });
    expect(issabel).toEqual({
      media_encryption: 'dtls',
      ice: true,
      avpf: true,
      rtcp_mux: true,
      certificate: true,
      codecs: ['opus', 'ulaw'],
      transport: '',
    });
    expect(readiness.readinessFromProfile(PROFILE_PLAIN).transport).toBe('transport-udp');
    const freepbx = readiness.readinessFromProfile({
      secret: 's3cret',
      media_encryption: 'dtls',
      icesupport: 'yes',
      avpf: 'yes',
      rtcp_mux: 'yes',
      dtls_auto_generate_cert: 'yes',
    });
    expect(readiness.isWebRTCReady(freepbx)).toBe(true);
    // The certificate file of the profile is judged by the same rule.
    expect(readiness.isWebRTCReady(readiness.readinessFromProfile({ ...PROFILE_READY, dtls_auto_generate_cert: 'no' }))).toBe(false);
    expect(
      readiness.isWebRTCReady(readiness.readinessFromProfile({ ...PROFILE_READY, dtls_auto_generate_cert: 'no', dtls_cert_file: certFile })),
    ).toBe(true);
    expect(readiness.isWebRTCReady(readiness.readinessFromProfile(PROFILE_PLAIN))).toBe(false);
    expect(readiness.readinessFromProfile(null)).toEqual({
      media_encryption: '',
      ice: false,
      avpf: false,
      rtcp_mux: false,
      certificate: false,
      codecs: [],
      transport: '',
    });
  });

  test('parseCodecList: every list form Asterisk and the PBX GUIs write', () => {
    expect(readiness.parseCodecList('(ulaw|alaw|gsm)')).toEqual(['ulaw', 'alaw', 'gsm']);
    expect(readiness.parseCodecList('ulaw,alaw')).toEqual(['ulaw', 'alaw']);
    expect(readiness.parseCodecList('ULAW&alaw')).toEqual(['ulaw', 'alaw']);
    expect(readiness.parseCodecList('opus,ULAW&alaw,opus')).toEqual(['opus', 'ulaw', 'alaw']);
    expect(readiness.parseCodecList('')).toEqual([]);
    expect(readiness.parseCodecList(null)).toEqual([]);
  });

  test('hasBrowserCodec: one codec a browser can offer is enough', () => {
    expect(readiness.hasBrowserCodec(['gsm', 'g729'])).toBe(false);
    expect(readiness.hasBrowserCodec(['opus'])).toBe(true);
    expect(readiness.hasBrowserCodec([])).toBe(false);
    expect(readiness.hasBrowserCodec(null)).toBe(false);
  });

  test('contactTransport: the transport parameter of a Contact URI', () => {
    expect(readiness.contactTransport(WS_URI)).toBe('ws');
    expect(readiness.contactTransport('<sip:100@pbx.example.com;transport=wss>;expires=600')).toBe('wss');
    expect(readiness.contactTransport('sip:100@10.0.0.9:5060;Transport=UDP')).toBe('udp');
    expect(readiness.contactTransport('sip:100@pbx.example.com:5061;transport=tls')).toBe('tls');
    expect(readiness.contactTransport('sip:100@10.0.0.9:5060')).toBeNull();
    expect(readiness.contactTransport(PN_URI)).toBe('tcp');
    expect(readiness.contactTransport(null)).toBeNull();
  });

  test('classifyContacts: browsers only, mixed with other devices, or unknown', () => {
    expect(readiness.classifyContacts([])).toBe('browser-only');
    expect(readiness.classifyContacts([contact(WS_URI, 'SIP.js/0.21.1'), contact('<sip:100@pbx.example.com;transport=wss>;expires=600')])).toBe(
      'browser-only',
    );
    expect(readiness.classifyContacts([contact(WS_URI), contact('sip:100@10.0.0.9:5060;transport=udp', 'Yealink T42S 66.84.0.25')])).toBe('mixed');
    // Registered by IP: no transport parameter at all.
    expect(readiness.classifyContacts([contact('sip:100@10.0.0.9', 'Yealink T42S 66.84.0.25')])).toBe('mixed');
    expect(readiness.classifyContacts([contact(PN_URI, 'Medut/1.0 (android)')])).toBe('mixed');
    expect(readiness.classifyContacts(null)).toBe('unknown');
  });

  test('sanitizeError: collapsed, redacted, cut at 300 characters, never empty', () => {
    expect(readiness.sanitizeError("UPDATE command denied to user 'opdesk'@'localhost'\n   for table 'asterisk'.'sip'")).toBe(DENIED);
    expect(readiness.sanitizeError('login failed for user root password=Tr0ub4dor&3 host=10.0.0.5')).toBe(
      'login failed for user root password=<redacted> host=10.0.0.5',
    );
    expect(readiness.sanitizeError("connect failed: Secret='hunter two' retry")).toBe('connect failed: Secret=<redacted> retry');
    expect(readiness.sanitizeError('token:abc123 next')).toBe('token=<redacted> next');
    expect(readiness.sanitizeError('{"password": "hunter2", "host": "pbx"}')).toBe('{"password=<redacted>, "host": "pbx"}');
    // Underscore-joined names, a quoted value never closed, and a quoted key with spaces.
    expect(readiness.sanitizeError('connect failed for DB_PASSWORD=p%40ssw0rd (errno 1045)')).toBe(
      'connect failed for DB_PASSWORD=<redacted> (errno 1045)',
    );
    expect(readiness.sanitizeError("user_token = 'abc' next")).toBe('user_token=<redacted> next');
    expect(readiness.sanitizeError(`password="hunter two`)).toBe('password=<redacted>');
    expect(readiness.sanitizeError(`password='a; b' and more`)).toBe(`password=<redacted> and more`);
    // The word alone is not a secret and stays; nothing of the value survives the cut.
    expect(readiness.sanitizeError('the SIP secret is reused by too many devices')).toBe('the SIP secret is reused by too many devices');
    expect(readiness.sanitizeError('secretary: John; tokens=5; password_hash: abc')).toBe('secretary: John; tokens=5; password_hash: abc');
    expect(readiness.sanitizeError('PASSWORD = "a b" ok')).toBe('PASSWORD=<redacted> ok');
    // The cut is for long error text; the redaction runs first, so a cut can never open a secret.
    expect(readiness.sanitizeError('x'.repeat(1000))).toHaveLength(300);
    expect(readiness.sanitizeError(`password=${'x'.repeat(400)}`)).toBe('password=<redacted>');
    const cut = readiness.sanitizeError(`${'y'.repeat(290)} password=${'z'.repeat(50)}`);
    expect(cut).toHaveLength(300);
    expect(cut).not.toContain('z');
    expect(readiness.sanitizeError(null)).toBe('no details');
    expect(readiness.sanitizeError('')).toBe('no details');
    expect(readiness.sanitizeError('  \n ')).toBe('no details');
  });

  test.each(['false', '0', 'no', ' FALSE '])('autoProvisionDisabled: the setting %j switches automatic provisioning off', async (value) => {
    settings.WEBRTC_AUTO_PROVISION = value;
    expect(await readiness.autoProvisionDisabled()).toBe(true);
  });

  test.each(['true', 'yes', '1', ''])('autoProvisionDisabled: the setting %j keeps it on', async (value) => {
    settings.WEBRTC_AUTO_PROVISION = value;
    expect(await readiness.autoProvisionDisabled()).toBe(false);
  });

  test('autoProvisionDisabled: an unset setting falls back to the environment variable', async () => {
    expect(await readiness.autoProvisionDisabled()).toBe(false);
    process.env.WEBRTC_AUTO_PROVISION = 'no';
    expect(await readiness.autoProvisionDisabled()).toBe(true);
    settings.WEBRTC_AUTO_PROVISION = 'true'; // the setting wins over the environment
    expect(await readiness.autoProvisionDisabled()).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('provisionExtensionWebrtc', () => {
  test('a failed write answers the write stage: no flag, no reload, one error line', async () => {
    const errors = errorLines();
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    expect(await readiness.provisionExtensionWebrtc(EXT, true, 'Issabel', { fixCodecs: false })).toEqual({ ok: false, stage: 'write', error: DENIED });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: false });
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledTimes(1);
  });

  test('a failed apply answers the apply stage: the flag was set first, one error line', async () => {
    const errors = errorLines();
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'Error: reload failed' });
    expect(await readiness.provisionExtensionWebrtc(EXT, true, 'Issabel', { fixCodecs: true })).toEqual({
      ok: false,
      stage: 'apply',
      error: 'Error: reload failed',
    });
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledTimes(1);
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith('Issabel');
    expect(errors).toHaveBeenCalledTimes(1);
  });

  test('success: the flag follows the write, the apply runs once, no error line', async () => {
    const errors = errorLines();
    expect(await readiness.provisionExtensionWebrtc(EXT, false, null, { fixCodecs: false })).toEqual({ ok: true });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, null, { fixCodecs: false });
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'no');
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith(null);
    expect(errors).not.toHaveBeenCalled();
  });

  test('a shadow instance never writes, whatever the caller asked', async () => {
    process.env.OPDESK_SHADOW = '1';
    expect(await readiness.provisionExtensionWebrtc(EXT, true, 'Issabel', { fixCodecs: false })).toMatchObject({ ok: false, stage: 'write' });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------

describe('ensureExtensionWebrtc', () => {
  const ensure = (over: Partial<readiness.EnsureInput> = {}) => readiness.ensureExtensionWebrtc({ extension: EXT, pbx: 'Issabel', ...over });
  const noWrites = () => {
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  };
  /** Not ready now, capable (generated certificate) once the provisioning is applied. */
  const appliedLive = () =>
    mocked(liveEndpointDetail).mockResolvedValueOnce({ ...LIVE_PLAIN }).mockResolvedValue({ ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'Yes' });

  test('ready from live state answers source live and touches nothing', async () => {
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_READY, DtlsCertFile: certFile });
    expect(await ensure()).toEqual({ webrtc_ready: true, provisioning: 'ready', notice: null, source: 'live', sidecar: null });
    // The registered devices are read (they decide whether the extension is shared); the profile is not.
    expect(endpointContacts).toHaveBeenCalledWith(EXT);
    expect(dbm.getExtensionSipProfile).not.toHaveBeenCalled();
    noWrites();
    expect(dbm.insertAuditLog).not.toHaveBeenCalled(); // no attempt, so no audit row
  });

  test('AMI unavailable: a ready database profile answers ready with source database', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(null);
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE_READY });
    expect(await ensure()).toEqual({ webrtc_ready: true, provisioning: 'ready', notice: null, source: 'database', sidecar: null });
    noWrites();
  });

  test('AMI unavailable and the profile unreadable: unknown, source none', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(null);
    mocked(dbm.getExtensionSipProfile).mockResolvedValue(null);
    expect(await ensure()).toEqual({
      webrtc_ready: false,
      provisioning: 'unknown',
      notice: expect.objectContaining({ code: 'webrtc.unknown' }),
      source: 'none',
      sidecar: null,
    });
    noWrites();
  });

  test('AMI unavailable with a plain profile: the registered devices are unknown, so nothing is written', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(null);
    mocked(endpointContacts).mockResolvedValue(null);
    expect(await ensure()).toMatchObject({
      webrtc_ready: false,
      provisioning: 'unknown',
      notice: { code: 'webrtc.unknown' },
      source: 'database',
    });
    noWrites();
  });

  test('no SIP account in the PBX: blocked before the devices are even read, nothing is written', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(null);
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ media_encryption: 'no', transport: 'transport-udp' });
    expect(await ensure()).toMatchObject({
      webrtc_ready: false,
      provisioning: 'blocked',
      notice: { code: 'webrtc.unknown' },
      source: 'database',
    });
    expect(endpointContacts).not.toHaveBeenCalled();
    noWrites();
  });

  test('a desk phone or mobile app on the extension: the browser sidecar, and the endpoint itself is never written', async () => {
    const sidecarLive = { ...LIVE_READY, ObjectName: '100w', DtlsCertFile: certFile };
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext === '100w' ? sidecarLive : LIVE_PLAIN) }));
    for (const uri of [DESK_URI, PN_URI, 'sip:100@10.0.0.9']) {
      jest.clearAllMocks();
      mocked(endpointContacts).mockResolvedValue([contact(uri)]);
      const out = await ensure();
      expect(out).toEqual({
        webrtc_ready: true,
        provisioning: 'sidecar',
        notice: null,
        source: 'live',
        sidecar: { extension: '100w', secret: expect.stringMatching(/^[A-Za-z0-9]{24}$/) },
      });
      expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
      expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    }
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'sidecar');
    // The live check read the sidecar, by the name the browser registers as.
    expect(mocked(liveEndpointDetail).mock.calls.map((c) => c[0])).toEqual(['100', '100w']);
    expect(fs.readFileSync(confPath, 'utf8')).toContain('callerid=Ann <100>\n');
    expect(astdb.get('AMPUSER/100/device')).toBe('100&100w');
  });

  test('shadow mode: blocked, nothing written', async () => {
    process.env.OPDESK_SHADOW = '1';
    expect(await ensure()).toMatchObject({ webrtc_ready: false, provisioning: 'blocked', notice: { code: 'webrtc.shadow' } });
    expect(endpointContacts).not.toHaveBeenCalled();
    noWrites();
  });

  test('a chan_sip device: never judged from its rows and never written; the browser gets the sidecar whatever the rows say', async () => {
    // Issabel 5 with Asterisk 18 as the owner's second server has it: 59 devices on chan_sip, no PJSIP
    // endpoint for them, rows that a tier-1 run of an earlier Desk had filled with browser options.
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) =>
      ext === '100w' ? { ...LIVE_READY, ObjectName: '100w', DtlsCertFile: certFile } : null,
    );
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE_READY });
    mocked(dbm.getExtensionDeviceTech).mockResolvedValue('sip');
    mocked(endpointContacts).mockResolvedValue([contact(DESK_URI)]);
    const out = await ensure();
    expect(out).toEqual({
      webrtc_ready: true,
      provisioning: 'sidecar',
      notice: null,
      source: 'live',
      sidecar: { extension: '100w', secret: expect.stringMatching(/^[A-Za-z0-9]{24}$/) },
    });
    // The main device's rows are chan_sip options: nothing is written into them, no apply runs, and
    // what is registered on the chan_sip device decides nothing.
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(endpointContacts).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'sidecar');
    expect(astdb.get('AMPUSER/100/device')).toBe('100&100w');
  });

  test('a chan_sip device without a SIP secret: blocked, and nothing is written', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(null);
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE_PLAIN, secret: '' });
    mocked(dbm.getExtensionDeviceTech).mockResolvedValue('sip');
    expect(await ensure()).toMatchObject({ webrtc_ready: false, provisioning: 'blocked' });
    noWrites();
  });

  test('legacySipDevice: only a device on chan_sip; a PJSIP device, no row and an outage are not', async () => {
    mocked(dbm.getExtensionDeviceTech).mockResolvedValueOnce('sip');
    expect(await readiness.legacySipDevice(EXT)).toBe(true);
    mocked(dbm.getExtensionDeviceTech).mockResolvedValueOnce('pjsip');
    expect(await readiness.legacySipDevice(EXT)).toBe(false);
    mocked(dbm.getExtensionDeviceTech).mockResolvedValueOnce(null);
    expect(await readiness.legacySipDevice(EXT)).toBe(false);
  });

  test('the manual toggle on a chan_sip device: the sidecar too, and the device is never written', async () => {
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) =>
      ext === '100w' ? { ...LIVE_READY, ObjectName: '100w', DtlsCertFile: certFile } : null,
    );
    mocked(dbm.getExtensionDeviceTech).mockResolvedValue('sip');
    expect(await readiness.setExtensionWebrtcManual(EXT, true, 'Issabel')).toMatchObject({
      webrtc_ready: true,
      provisioning: 'sidecar',
    });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  test('WEBRTC_AUTO_PROVISION=false: disabled, nothing written', async () => {
    settings.WEBRTC_AUTO_PROVISION = 'false';
    expect(await ensure()).toMatchObject({ webrtc_ready: false, provisioning: 'disabled', notice: { code: 'webrtc.autoDisabled' } });
    expect(endpointContacts).not.toHaveBeenCalled();
    noWrites();
  });

  test('a browser-only extension is provisioned: one write, the flag, one apply, and the live re-check says provisioned', async () => {
    appliedLive();
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI, 'SIP.js/0.21.1')]);
    expect(await ensure({ pbx: 'FreePBX' })).toEqual({ webrtc_ready: true, provisioning: 'provisioned', notice: null, source: 'live', sidecar: null });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'FreePBX', { fixCodecs: false });
    // The flag follows the successful write, before the apply is judged.
    const order = (m: jest.Mock) => m.mock.invocationCallOrder[0];
    expect(order(mocked(dbm.writeExtensionWebrtc))).toBeLessThan(order(mocked(dbm.setUsersWebrtcFlag)));
    expect(order(mocked(dbm.setUsersWebrtcFlag))).toBeLessThan(order(mocked(reloadAsteriskSipDetail)));
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'yes');
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
  });

  test('no contact at all is browser-only too', async () => {
    appliedLive();
    expect(await ensure()).toMatchObject({ provisioning: 'provisioned' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['(ulaw|alaw|gsm)', { fixCodecs: false }],
    ['(ulaw|alaw|gsm|opus|g729)', { fixCodecs: true, codecs: 'opus,ulaw,alaw,gsm,g729' }],
    ['(gsm|g729)', { fixCodecs: true, codecs: WIDE }],
  ] as const)('the live Allow list %s decides the codec rows (%j)', async (allow, rows) => {
    mocked(liveEndpointDetail)
      .mockResolvedValueOnce({ ...LIVE_PLAIN, Allow: allow })
      .mockResolvedValue({ ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'Yes' });
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    await ensure();
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', rows);
  });

  test('an empty live Allow list: the profile decides, and only an empty profile asks the PBX-wide list', async () => {
    const emptyLiveAllow = () =>
      mocked(liveEndpointDetail)
        .mockResolvedValueOnce({ ...LIVE_PLAIN, Allow: '' })
        .mockResolvedValue({ ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'Yes' });
    emptyLiveAllow();
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE_PLAIN, allow: 'ulaw' });
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    await ensure();
    expect(dbm.getExtensionSipProfile).toHaveBeenCalledWith(EXT);
    expect(dbm.writeExtensionWebrtc).toHaveBeenLastCalledWith(EXT, true, 'Issabel', { fixCodecs: false });
    expect(dbm.getPbxDefaultCodecs).not.toHaveBeenCalled();

    readiness.resetProvisioningState();
    emptyLiveAllow();
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE_PLAIN, allow: 'gsm' });
    await ensure();
    expect(dbm.writeExtensionWebrtc).toHaveBeenLastCalledWith(EXT, true, 'Issabel', { fixCodecs: true, codecs: WIDE });
    expect(dbm.getPbxDefaultCodecs).not.toHaveBeenCalled();

    readiness.resetProvisioningState();
    emptyLiveAllow();
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE_PLAIN, allow: '' });
    mocked(dbm.getPbxDefaultCodecs).mockResolvedValue(['gsm', 'g729']);
    await ensure();
    expect(dbm.getPbxDefaultCodecs).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenLastCalledWith(EXT, true, 'Issabel', { fixCodecs: true, codecs: WIDE });
  });

  test('applied but not live yet: pending_apply, and the settings stay written', async () => {
    mocked(liveEndpointDetail).mockResolvedValueOnce({ ...LIVE_PLAIN }).mockResolvedValueOnce({ ...LIVE_PLAIN });
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    expect(await ensure()).toEqual({
      webrtc_ready: false,
      provisioning: 'pending_apply',
      notice: expect.objectContaining({ code: 'webrtc.pendingApply' }),
      source: 'live',
      sidecar: null,
    });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'yes');
  });

  test('a denied write: failed with the sanitized driver message, no reload, the flag untouched, one error line', async () => {
    const errors = errorLines();
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: "UPDATE   command denied to user 'opdesk'@'localhost'\nfor table 'asterisk'.'sip'" });
    const out = await ensure();
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'failed', notice: { code: 'webrtc.provisionFailed', detail: DENIED } });
    expect(out.notice?.message).toContain('could not be written');
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(errors).toHaveBeenCalledTimes(1);
  });

  test('a failed apply: failed with the apply message and the error in the notice; the flag follows the successful write', async () => {
    const errors = errorLines();
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'Error: reload   failed' });
    const out = await ensure();
    expect(out).toMatchObject({
      webrtc_ready: false,
      provisioning: 'failed',
      notice: { code: 'webrtc.provisionFailed', detail: 'Error: reload failed' },
    });
    expect(out.notice?.message).toContain('did not apply');
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'yes');
    expect(errors).toHaveBeenCalledTimes(1);
  });

  test('one audit row per attempt, carrying the actor, the outcome and the notice code', async () => {
    appliedLive();
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    await readiness.ensureExtensionWebrtc({ extension: EXT, pbx: 'Issabel', actor: { actorExt: EXT, actorUserId: 7 } });
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    const [action, entityType, opts] = mocked(dbm.insertAuditLog).mock.calls[0] as [string, string, Record<string, unknown>];
    expect([action, entityType]).toEqual(['update', 'extension']);
    expect(opts).toMatchObject({ actorExt: EXT, actorUserId: 7, entityId: EXT, summary: 'auto-provision WebRTC: provisioned' });
    expect(JSON.parse(opts.detail as string)).toEqual({
      trigger: 'webrtc-config',
      extension: EXT,
      provisioning: 'provisioned',
      source: 'live',
      notice: null,
      error: null,
    });
  });

  test.each([
    [
      'pending_apply',
      'pending_apply',
      { ok: true, error: null },
      'not-live',
      { provisioning: 'pending_apply', notice: 'webrtc.pendingApply', error: null },
    ],
    [
      'failed (write)',
      'failed',
      { ok: true, error: null },
      'write',
      { provisioning: 'failed', notice: 'webrtc.provisionFailed', error: DENIED },
    ],
    [
      'failed (apply)',
      'failed',
      { ok: false, error: 'reload failed' },
      'apply',
      { provisioning: 'failed', notice: 'webrtc.provisionFailed', error: 'reload failed' },
    ],
  ] as const)('the audit row of a %s attempt names the outcome', async (_label, provisioning, reload, arm, expected) => {
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    mocked(reloadAsteriskSipDetail).mockResolvedValue(reload);
    if (arm === 'not-live') mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_PLAIN });
    if (arm === 'write') mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    const out = await ensure();
    expect(out.provisioning).toBe(provisioning);
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    const [, , opts] = mocked(dbm.insertAuditLog).mock.calls[0] as [string, string, Record<string, unknown>];
    expect(opts.summary).toBe(`auto-provision WebRTC: ${provisioning}`);
    expect(JSON.parse(opts.detail as string)).toMatchObject(expected);
    // An actor that was not given is stored as null, never as undefined.
    expect(opts).toMatchObject({ actorExt: null, actorUserId: null });
  });

  test('one in-flight run per extension: concurrent requests share the single write and apply', async () => {
    // Asterisk keeps showing the plain endpoint until the apply has landed.
    let live: Record<string, string> = { ...LIVE_PLAIN };
    mocked(liveEndpointDetail).mockImplementation(async () => ({ ...live }));
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    let release!: (value: { ok: true }) => void;
    mocked(dbm.writeExtensionWebrtc).mockImplementation(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          release = resolve;
        }),
    );
    const first = ensure();
    const second = ensure();
    // Both requests pass the tier selection (a read of the sidecar block) and reach the single write.
    for (let i = 0; i < 400 && mocked(dbm.writeExtensionWebrtc).mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    live = { ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'Yes' };
    release({ ok: true });
    expect(await first).toMatchObject({ webrtc_ready: true, provisioning: 'provisioned' });
    expect(await second).toMatchObject({ webrtc_ready: true, provisioning: 'provisioned' });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    // The finished run leaves the in-flight map: a later request that is not ready starts a
    // run of its own instead of getting the old answer.
    live = { ...LIVE_PLAIN };
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: true });
    expect(await ensure()).toMatchObject({ provisioning: 'pending_apply' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(2);
  });

  test('the retry memory: a failed attempt is answered again inside the window, without a new write', async () => {
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    const first = await ensure();
    expect(first).toMatchObject({ provisioning: 'failed', notice: { code: 'webrtc.provisionFailed' } });
    expect(await ensure()).toEqual(first);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1); // a remembered answer is not a new attempt
  });

  test('the retry memory: a ready live detail still answers ready during the window', async () => {
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    await ensure();
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'Yes' });
    expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'ready' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
  });

  test('the retry memory: once the window has passed the next request tries again', async () => {
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    await ensure();
    now += readiness.PROVISION_RETRY_SECONDS - 1;
    await ensure();
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1); // still inside
    now += 2;
    await ensure();
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(2); // the window has passed
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(2);
  });

  test('the retry memory: resetProvisioningState lets the next request write again', async () => {
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    await ensure();
    readiness.resetProvisioningState();
    await ensure();
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// An extension that became shared after it was made WebRTC-ready -- by a tier-1 run or by the
// Issabel panel's own WebRTC option. The live test of 2026-12-02 found Asterisk offering
// DTLS-SRTP to the desk phone, which could not negotiate media any more.
// ---------------------------------------------------------------------------

describe('a WebRTC-ready endpoint a desk phone is registered on', () => {
  const ensure = (over: Partial<readiness.EnsureInput> = {}) => readiness.ensureExtensionWebrtc({ extension: EXT, pbx: 'Issabel', ...over });
  const manual = (enabled: boolean) => readiness.setExtensionWebrtcManual(EXT, enabled, 'Issabel');
  const READY_DETAIL = () => ({ ...LIVE_READY, DtlsCertFile: certFile });
  const READY: readiness.EnsureResult = { webrtc_ready: true, provisioning: 'ready', notice: null, source: 'live', sidecar: null };
  /** A desk phone registered on the extension. */
  const DESK = [contact(DESK_URI, 'Yealink T42S 66.84.0.25')];
  const SHARED_FAILURE = 'The extension is shared with a desk phone or a mobile app, and its plain media profile could not be restored.';
  const SHARED_PENDING = 'The plain media profile was saved, but Asterisk has not loaded it yet.';
  const SIDECAR = { extension: '100w', secret: expect.stringMatching(/^[A-Za-z0-9]{24}$/) };
  const auditRow = () => (mocked(dbm.insertAuditLog).mock.calls[0] as [string, string, Record<string, unknown>])[2];
  /** The order of a mock's n-th call, to compare the order of two steps. */
  const order = (m: jest.Mock, n = 0): number => m.mock.invocationCallOrder[n];
  /** The live state as the repair finds it and leaves it: WebRTC, plain once the apply landed, then the companion. */
  const repairable = () =>
    mocked(liveEndpointDetail)
      .mockReset()
      .mockResolvedValueOnce(READY_DETAIL())
      .mockResolvedValueOnce({ ...LIVE_PLAIN })
      .mockResolvedValue({ ...LIVE_READY, ObjectName: '100w', DtlsCertFile: certFile });
  /** The live state of an extension with a sidecar: the companion capable, the main endpoint as given. */
  const liveWith = (main: Record<string, string>) =>
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext === '100w' ? { ...LIVE_READY, ObjectName: '100w', DtlsCertFile: certFile } : main) }));
  /** A sidecar of the extension, as an earlier provisioning left it. */
  const withSidecar = async (): Promise<void> => {
    liveWith(LIVE_PLAIN);
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await ensure()).toMatchObject({ provisioning: 'sidecar' });
    jest.clearAllMocks();
    readiness.resetProvisioningState();
  };
  /** Nothing was written, and no sidecar exists. */
  const noWrites = () => {
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(fs.existsSync(confPath)).toBe(false);
  };
  // A queued live answer a test did not consume must not leak into the next test (clearAllMocks keeps the queue).
  afterEach(() => mocked(liveEndpointDetail).mockReset());

  test('the plain profile is written back and applied, Asterisk shows it, and the browser gets the sidecar', async () => {
    repairable();
    mocked(endpointContacts).mockResolvedValue(DESK);
    const errors = errorLines();
    const out = await ensure({ actor: { actorExt: EXT, actorUserId: 7 } });
    expect(out).toEqual({ webrtc_ready: true, provisioning: 'sidecar', notice: null, source: 'live', sidecar: SIDECAR });
    // The strict write with the plain profile, ONE apply, and the live re-check only after it.
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, 'Issabel', { fixCodecs: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith('Issabel');
    expect(order(mocked(dbm.writeExtensionWebrtc))).toBeLessThan(order(mocked(reloadAsteriskSipDetail)));
    expect(order(mocked(reloadAsteriskSipDetail))).toBeLessThan(order(mocked(liveEndpointDetail), 1));
    expect(mocked(liveEndpointDetail).mock.calls.map((c) => c[0])).toEqual([EXT, EXT, '100w']);
    // The Desk's flag follows the state of each step: no after the plain write, sidecar once it exists.
    expect(mocked(dbm.setUsersWebrtcFlag).mock.calls).toEqual([[EXT, 'no'], [EXT, 'sidecar']]);
    // The sidecar exists, and a call to the number reaches it.
    expect(fs.readFileSync(confPath, 'utf8')).toContain('; 100w\n[100w]\n');
    expect(astdb.get('AMPUSER/100/device')).toBe('100&100w');
    // One attempt, one audit row, with the trigger of the request; the secret never reaches it.
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    expect(auditRow()).toMatchObject({ actorExt: EXT, actorUserId: 7, entityId: EXT, summary: 'auto-provision WebRTC: sidecar' });
    expect(JSON.parse(auditRow().detail as string)).toEqual({
      trigger: 'webrtc-config',
      extension: EXT,
      provisioning: 'sidecar',
      source: 'live',
      notice: null,
      error: null,
    });
    expect(String(auditRow().detail)).not.toContain(out.sidecar?.secret);
    expect(errors).not.toHaveBeenCalled();
  });

  test.each([
    ['a denied write', 'write', "UPDATE   command denied to user 'opdesk'@'localhost'\nfor table 'asterisk'.'sip'", DENIED],
    ['a failed apply', 'apply', 'Error: reload   failed', 'Error: reload failed'],
  ] as const)('%s: failed with the sanitized reason, and no sidecar is created', async (_why, stage, error, detail) => {
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(DESK);
    if (stage === 'write') mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error });
    else mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error });
    const errors = errorLines();
    expect(await ensure()).toEqual({
      webrtc_ready: false,
      provisioning: 'failed',
      notice: { code: 'webrtc.provisionFailed', message: SHARED_FAILURE, detail },
      source: 'live',
      sidecar: null,
    });
    if (stage === 'write') {
      expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
      expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    } else {
      expect(mocked(dbm.setUsersWebrtcFlag).mock.calls).toEqual([[EXT, 'no']]); // the plain write succeeded
    }
    expect(dbm.getExtensionDialContext).not.toHaveBeenCalled();
    expect(fs.existsSync(confPath)).toBe(false);
    expect(writes()).toEqual([]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(auditRow()).toMatchObject({ summary: 'auto-provision WebRTC: failed' });
    expect(JSON.parse(auditRow().detail as string)).toMatchObject({
      trigger: 'webrtc-config',
      provisioning: 'failed',
      notice: 'webrtc.provisionFailed',
      error: detail,
    });
  });

  test('Asterisk still shows the WebRTC endpoint after the write: pending_apply, no sidecar yet, and the answer is remembered', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(DESK);
    const out = await ensure();
    expect(out).toEqual({ webrtc_ready: false, provisioning: 'pending_apply', notice: { code: 'webrtc.pendingApply', message: SHARED_PENDING }, source: 'live', sidecar: null });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(mocked(dbm.setUsersWebrtcFlag).mock.calls).toEqual([[EXT, 'no']]);
    expect(fs.existsSync(confPath)).toBe(false);
    expect(writes()).toEqual([]);
    // Remembered: the next request inside the window neither writes again nor creates the sidecar.
    expect(await ensure()).toEqual(out);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
  });

  test('an endpoint Asterisk will not show after the write is not proven plain: pending_apply as well, no sidecar', async () => {
    mocked(liveEndpointDetail).mockReset().mockResolvedValueOnce(READY_DETAIL()).mockResolvedValue(null);
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await ensure()).toMatchObject({
      webrtc_ready: false,
      provisioning: 'pending_apply',
      notice: { code: 'webrtc.pendingApply', message: SHARED_PENDING },
      source: 'live',
      sidecar: null,
    });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(confPath)).toBe(false);
    expect(writes()).toEqual([]);
  });

  test('calls are up when the plain profile is written: put off -- pending_apply with webrtc.busyLine, recorded as put off, no sidecar yet', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(DESK);
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'calls are active', deferred: true });
    const errors = errorLines();
    const out = await ensure();
    expect(out).toEqual({
      webrtc_ready: false,
      provisioning: 'pending_apply',
      notice: {
        code: 'webrtc.busyLine',
        message: 'The plain media profile of the extension was saved. Calls are active on the PBX, so it is applied as soon as the line is free.',
      },
      source: 'live',
      sidecar: null,
    });
    // The strict write with the plain profile happened; the Desk applies it itself once the line is free.
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, 'Issabel', { fixCodecs: false });
    expect(mocked(dbm.setUsersWebrtcFlag).mock.calls).toEqual([[EXT, 'no']]);
    expect(dbm.getExtensionDialContext).not.toHaveBeenCalled();
    expect(fs.existsSync(confPath)).toBe(false);
    expect(writes()).toEqual([]);
    // One attempt, recorded as put off -- never as a failure: no error line, and the audit row says it.
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    expect(auditRow()).toMatchObject({ entityId: EXT, summary: 'auto-provision WebRTC: pending_apply' });
    expect(JSON.parse(auditRow().detail as string)).toEqual({
      trigger: 'webrtc-config',
      extension: EXT,
      provisioning: 'pending_apply',
      source: 'live',
      notice: 'webrtc.busyLine',
      error: null,
    });
    expect(errors).not.toHaveBeenCalled();
    // Remembered like any not-yet-live attempt: the next request inside the window writes nothing again.
    expect(await ensure()).toEqual(out);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
  });

  test('the shared-extension guard records the put-off repair the same way, and repairs nothing', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(DESK);
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'calls are active', deferred: true });
    const errors = errorLines();
    const out = await readiness.reconcileSharedExtension(EXT, 'Issabel');
    expect(out.repaired).toBe(false);
    expect(out.result).toMatchObject({ webrtc_ready: false, provisioning: 'pending_apply', notice: { code: 'webrtc.busyLine' }, sidecar: null });
    expect(fs.existsSync(confPath)).toBe(false);
    expect(writes()).toEqual([]);
    expect(auditRow()).toMatchObject({ entityId: EXT, summary: 'shared-extension repair: pending_apply' });
    expect(JSON.parse(auditRow().detail as string)).toMatchObject({ trigger: 'shared-guard', provisioning: 'pending_apply', notice: 'webrtc.busyLine' });
    expect(errors).not.toHaveBeenCalled();
  });

  const deviceCases: Array<[string, ReturnType<typeof contact>[] | null]> = [
    ['no contact', []],
    ['WebSocket-only contacts', [contact(WS_URI, 'SIP.js/0.21.1')]],
    ['unknown devices', null], // not mixed: the answer is what it was before the devices were read at all
  ];
  test.each(deviceCases)('ready with %s: nothing is written and no attempt is recorded', async (_why, contacts) => {
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(contacts);
    expect(await ensure()).toEqual(READY);
    noWrites();
    expect(writes()).toEqual([]);
    expect(dbm.insertAuditLog).not.toHaveBeenCalled();
  });

  test('WEBRTC_AUTO_PROVISION=false: the answer stays ready, without a notice and without a write', async () => {
    settings.WEBRTC_AUTO_PROVISION = 'false';
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await ensure()).toEqual(READY);
    noWrites();
    expect(writes()).toEqual([]);
    expect(dbm.insertAuditLog).not.toHaveBeenCalled();
  });

  test('shadow mode: the answer stays ready, and nothing beyond the live endpoint is read or written', async () => {
    process.env.OPDESK_SHADOW = '1';
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await ensure()).toEqual(READY);
    expect(endpointContacts).not.toHaveBeenCalled();
    expect(dbm.getSetting).not.toHaveBeenCalled();
    noWrites();
    expect(writes()).toEqual([]);
  });

  const registeredCases: Array<[string, ReturnType<typeof contact>[]]> = [
    ['a desk phone', DESK],
    ['browsers only', [contact(WS_URI, 'SIP.js/0.21.1')]],
    ['no contact', []],
  ];
  test.each(registeredCases)('an extension that already has a sidecar answers the sidecar whatever is registered (%s); the main endpoint is never written', async (_why, contacts) => {
    await withSidecar();
    // Asterisk loads the main endpoint as WebRTC (the panel's option, say): the browser still gets the companion.
    liveWith(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(contacts);
    expect(await ensure()).toEqual({ webrtc_ready: true, provisioning: 'sidecar', notice: null, source: 'live', sidecar: SIDECAR });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(mocked(dbm.setUsersWebrtcFlag).mock.calls).toEqual([[EXT, 'sidecar']]);
    // A steady sidecar: only the astdb keys were read, nothing was reloaded.
    expect(writes().map((c) => c[0])).toEqual(['DBGet', 'DBGet', 'DBGet', 'DBGet', 'DBGet']);
    expect(mocked(liveEndpointDetail).mock.calls.map((c) => c[0])).toEqual([EXT, '100w']);
  });

  test('the manual toggle on repairs too, with the trigger of the toggle: WEBRTC_AUTO_PROVISION is not consulted', async () => {
    settings.WEBRTC_AUTO_PROVISION = 'false';
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(DESK);
    // The automatic path leaves the endpoint alone (the switch); the administrator asked for the change.
    expect(await ensure()).toEqual(READY);
    repairable(); // the same moment, as the administrator's toggle finds it
    expect(await manual(true)).toEqual({ webrtc_ready: true, provisioning: 'sidecar', notice: null, source: 'live', sidecar: SIDECAR });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, 'Issabel', { fixCodecs: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(auditRow()).toMatchObject({ actorExt: null, actorUserId: null, entityId: EXT, summary: 'manual WebRTC toggle: sidecar' });
    expect(JSON.parse(auditRow().detail as string)).toMatchObject({ trigger: 'webrtc-toggle', provisioning: 'sidecar' });
  });

  test('the manual toggle on, a denied write: failed with the shared sentence and the sanitized reason, no sidecar', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(DESK);
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    expect(await manual(true)).toEqual({
      webrtc_ready: false,
      provisioning: 'failed',
      notice: { code: 'webrtc.provisionFailed', message: SHARED_FAILURE, detail: DENIED },
      source: 'live',
      sidecar: null,
    });
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(fs.existsSync(confPath)).toBe(false);
    expect(JSON.parse(auditRow().detail as string)).toMatchObject({ trigger: 'webrtc-toggle', provisioning: 'failed' });
  });

  test('the manual toggle on with no desk phone: ready, as before', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    expect(await manual(true)).toEqual(READY);
    noWrites();
  });

  const cases: Array<[boolean, string, Parameters<typeof readiness.needsSharedRepair>[0]]> = [
    [true, 'a desk phone on a usable WebRTC endpoint', { sidecar: false, dtlsMedia: true, contacts: [contact(DESK_URI)] }],
    [true, 'a browser and a desk phone', { sidecar: false, dtlsMedia: true, contacts: [contact(WS_URI), contact(DESK_URI)] }],
    [true, 'a mobile app (a pn-* URI over TCP)', { sidecar: false, dtlsMedia: true, contacts: [contact(PN_URI, 'Medut/1.0 (android)')] }],
    [true, 'a registration by IP, no transport named', { sidecar: false, dtlsMedia: true, contacts: [contact('sip:100@10.0.0.9')] }],
    [false, 'a sidecar exists', { sidecar: true, dtlsMedia: true, contacts: [contact(DESK_URI)] }],
    [false, 'the endpoint Asterisk loaded is plain', { sidecar: false, dtlsMedia: false, contacts: [contact(DESK_URI)] }],
    [false, 'the live state is unknown', { sidecar: false, dtlsMedia: null, contacts: [contact(DESK_URI)] }],
    [false, 'no contact', { sidecar: false, dtlsMedia: true, contacts: [] }],
    [false, 'browsers only', { sidecar: false, dtlsMedia: true, contacts: [contact(WS_URI)] }],
    [false, 'the devices are unknown', { sidecar: false, dtlsMedia: true, contacts: null }],
    [false, 'the devices were not read', { sidecar: false, dtlsMedia: true, contacts: undefined }],
  ];
  test.each(cases)('needsSharedRepair is %s: %s', (expected, _why, input) => {
    expect(readiness.needsSharedRepair(input)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// An endpoint with WebRTC media whose transport names one of Issabel's non-WebSocket transports
// (the panel's own `transport=transport-udp`). The live test of 2026-12-02 on the final 1.2.0
// build: answered `ready`, the browser registered over the WebSocket, and every inbound call
// failed with CONGESTION at once -- Asterisk cannot send to a WebSocket contact through a UDP
// transport. The outbound direction worked, so nothing told the user.
// ---------------------------------------------------------------------------

describe('an endpoint with WebRTC media behind a non-WebSocket transport', () => {
  const ensure = (over: Partial<readiness.EnsureInput> = {}) => readiness.ensureExtensionWebrtc({ extension: EXT, pbx: 'Issabel', ...over });
  const manual = (enabled: boolean) => readiness.setExtensionWebrtcManual(EXT, enabled, 'Issabel');
  /** WebRTC media pinned to Issabel's UDP transport: what Asterisk loaded for extension 6002. */
  const PINNED = (): Record<string, string> => ({ ...LIVE_READY, DtlsCertFile: certFile, Transport: 'transport-udp' });
  /** The same media on a usable endpoint: what the tier-1 write leaves behind (it blanks the transport). */
  const USABLE = (): Record<string, string> => ({ ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'Yes' });
  const SIDECAR_LIVE = (): Record<string, string> => ({ ...LIVE_READY, ObjectName: '100w', DtlsCertFile: certFile });
  const DESK = [contact(DESK_URI, 'Yealink T42S 66.84.0.25')];
  const SIDECAR = { extension: '100w', secret: expect.stringMatching(/^[A-Za-z0-9]{24}$/) };
  const REPAIRED: readiness.EnsureResult = { webrtc_ready: true, provisioning: 'sidecar', notice: null, source: 'live', sidecar: SIDECAR };
  const READY: readiness.EnsureResult = { webrtc_ready: true, provisioning: 'ready', notice: null, source: 'live', sidecar: null };
  const auditRow = () => (mocked(dbm.insertAuditLog).mock.calls[0] as [string, string, Record<string, unknown>])[2];
  /** The live state as the repair finds it and leaves it: pinned, plain once the apply landed, then the companion. */
  const repairable = () =>
    mocked(liveEndpointDetail).mockReset().mockResolvedValueOnce(PINNED()).mockResolvedValueOnce({ ...LIVE_PLAIN }).mockResolvedValue(SIDECAR_LIVE());
  const noWrites = () => {
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(fs.existsSync(confPath)).toBe(false);
  };
  // A queued live answer a test did not consume must not leak into the next test (clearAllMocks keeps the queue).
  afterEach(() => mocked(liveEndpointDetail).mockReset());

  test('no desk phone: provisioned -- the tier-1 write blanks the transport, and the live re-check judges it', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    mocked(liveEndpointDetail).mockReset().mockResolvedValueOnce(PINNED()).mockResolvedValue(USABLE());
    expect(await ensure()).toEqual({ webrtc_ready: true, provisioning: 'provisioned', notice: null, source: 'live', sidecar: null });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    // The live Allow list has opus, behind the narrowband codecs: it is rewritten wideband first, nothing lost.
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: true, codecs: 'opus,ulaw,alaw,gsm,g729' });
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'yes');
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(mocked(liveEndpointDetail).mock.calls.map((c) => c[0])).toEqual([EXT, EXT]);
    expect(fs.existsSync(confPath)).toBe(false);
  });

  test('no desk phone, and Asterisk still shows the transport after the write: pending_apply, never provisioned', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    mocked(liveEndpointDetail).mockResolvedValue(PINNED());
    const out = await ensure();
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'pending_apply', notice: { code: 'webrtc.pendingApply' } });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: true, codecs: 'opus,ulaw,alaw,gsm,g729' });
    expect(fs.existsSync(confPath)).toBe(false);
  });

  test('a desk phone: the repair -- the plain profile back, applied, and the sidecar once Asterisk shows it plain', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    repairable();
    mocked(endpointContacts).mockResolvedValue(DESK);
    const errors = errorLines();
    const out = await ensure({ actor: { actorExt: EXT, actorUserId: 7 } });
    expect(out).toEqual(REPAIRED);
    // What keeps the browser from using the endpoint is no reason to leave the desk phone on DTLS:
    // the main endpoint is written back, ONE apply, the live re-check only after it.
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, 'Issabel', { fixCodecs: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(mocked(liveEndpointDetail).mock.calls.map((c) => c[0])).toEqual([EXT, EXT, '100w']);
    expect(mocked(dbm.setUsersWebrtcFlag).mock.calls).toEqual([[EXT, 'no'], [EXT, 'sidecar']]);
    expect(fs.readFileSync(confPath, 'utf8')).toContain('; 100w\n[100w]\n');
    expect(astdb.get('AMPUSER/100/device')).toBe('100&100w');
    // One attempt, one audit row, with the trigger of the request; the secret never reaches it.
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    expect(auditRow()).toMatchObject({ actorExt: EXT, actorUserId: 7, entityId: EXT, summary: 'auto-provision WebRTC: sidecar' });
    expect(JSON.parse(auditRow().detail as string)).toMatchObject({ trigger: 'webrtc-config', provisioning: 'sidecar' });
    expect(String(auditRow().detail)).not.toContain(out.sidecar?.secret);
    expect(errors).not.toHaveBeenCalled();
  });

  test('a desk phone, and Asterisk still shows the DTLS endpoint after the write (its transport included): pending_apply, no sidecar', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    // Still not usable -- but still DTLS, which is what breaks the desk phone: the endpoint is
    // not proven plain, so the companion is not given.
    mocked(liveEndpointDetail).mockResolvedValue(PINNED());
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await ensure()).toMatchObject({ webrtc_ready: false, provisioning: 'pending_apply', notice: { code: 'webrtc.pendingApply' } });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, 'Issabel', { fixCodecs: false });
    expect(mocked(dbm.setUsersWebrtcFlag).mock.calls).toEqual([[EXT, 'no']]);
    expect(fs.existsSync(confPath)).toBe(false);
    expect(writes()).toEqual([]);
  });

  test('the shared-extension guard\'s own decision reads the protocols too: repaired without any browser', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    repairable();
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await readiness.reconcileSharedExtension(EXT, 'Issabel')).toEqual({ repaired: true, result: REPAIRED });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, 'Issabel', { fixCodecs: false });
    expect(JSON.parse(auditRow().detail as string)).toMatchObject({ trigger: 'shared-guard', provisioning: 'sidecar' });
  });

  test('the manual toggle on repairs it too when a desk phone is registered: never the sidecar on a DTLS endpoint', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    repairable();
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await manual(true)).toEqual(REPAIRED);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, 'Issabel', { fixCodecs: false });
    expect(JSON.parse(auditRow().detail as string)).toMatchObject({ trigger: 'webrtc-toggle', provisioning: 'sidecar' });
  });

  test('the manual toggle on without a desk phone: the endpoint itself is converted, provisioned once the transport is gone', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    mocked(liveEndpointDetail).mockReset().mockResolvedValueOnce(PINNED()).mockResolvedValue(USABLE());
    expect(await manual(true)).toEqual({ webrtc_ready: true, provisioning: 'provisioned', notice: null, source: 'live', sidecar: null });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: true, codecs: 'opus,ulaw,alaw,gsm,g729' });
    expect(fs.existsSync(confPath)).toBe(false);
  });

  test('a WebSocket transport the file knows (Issabel\'s transport-wss): ready, and nothing is written', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_READY, DtlsCertFile: certFile, Transport: 'transport-wss' });
    expect(await ensure()).toEqual(READY);
    noWrites();
  });

  test('a transport the file does not list: ready, and nothing is written', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_READY, DtlsCertFile: certFile, Transport: 'transport-xyz' });
    expect(await ensure()).toEqual(READY);
    noWrites();
  });

  test('no transports file (another PBX flavour, a Desk that cannot read it): the answer is what it was before', async () => {
    mocked(liveEndpointDetail).mockResolvedValue(PINNED());
    expect(await ensure()).toEqual(READY);
    noWrites();
    // A desk phone is repaired then as before, on the media alone.
    mocked(liveEndpointDetail).mockReset().mockResolvedValueOnce(PINNED()).mockResolvedValueOnce({ ...LIVE_PLAIN }).mockResolvedValue(SIDECAR_LIVE());
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await ensure()).toEqual(REPAIRED);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, 'Issabel', { fixCodecs: false });
  });

  test('AMI silent: a ready profile pinned to the UDP transport is not ready either, and the tier-1 write runs', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    mocked(liveEndpointDetail).mockResolvedValue(null);
    mocked(dbm.getExtensionSipProfile).mockResolvedValue({ ...PROFILE_READY, transport: 'transport-udp' });
    expect(await ensure()).toMatchObject({ webrtc_ready: false, provisioning: 'pending_apply', source: 'database' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: false });
  });

  test('the companion endpoint is judged by the same rule: one Asterisk shows behind a known non-WebSocket transport is not answered', async () => {
    transportsFile = ISSABEL_TRANSPORTS;
    // A plain main endpoint with a desk phone: the sidecar tier. The companion as Asterisk loaded it is pinned.
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({
      ...(ext === '100w' ? { ...LIVE_READY, ObjectName: '100w', DtlsCertFile: certFile, Transport: 'transport-udp' } : LIVE_PLAIN),
    }));
    mocked(endpointContacts).mockResolvedValue(DESK);
    const out = await ensure();
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'failed', notice: { code: 'webrtc.provisionFailed' }, sidecar: null });
    expect(out.notice?.message).toBe('The browser sidecar was saved, but Asterisk has not loaded it yet.');
    expect(fs.readFileSync(confPath, 'utf8')).toContain('; 100w\n[100w]\n'); // the companion was written; only the live state refused it
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// reconcileSharedExtension: the repair for a caller that has no browser answer to give (the
// shared-extension guard).
// ---------------------------------------------------------------------------

describe('reconcileSharedExtension', () => {
  const READY_DETAIL = () => ({ ...LIVE_READY, DtlsCertFile: certFile });
  const DESK = [contact(DESK_URI, 'Yealink T42S 66.84.0.25')];
  const REPAIRED: readiness.SharedReconcile = {
    repaired: true,
    result: {
      webrtc_ready: true,
      provisioning: 'sidecar',
      notice: null,
      source: 'live',
      sidecar: { extension: '100w', secret: expect.stringMatching(/^[A-Za-z0-9]{24}$/) },
    },
  };
  const auditRow = () => (mocked(dbm.insertAuditLog).mock.calls[0] as [string, string, Record<string, unknown>])[2];
  /** The live state as the repair finds it and leaves it: WebRTC, plain once the apply landed, then the companion. */
  const repairable = () =>
    mocked(liveEndpointDetail)
      .mockReset()
      .mockResolvedValueOnce(READY_DETAIL())
      .mockResolvedValueOnce({ ...LIVE_PLAIN })
      .mockResolvedValue({ ...LIVE_READY, ObjectName: '100w', DtlsCertFile: certFile });
  const reconcile = () => readiness.reconcileSharedExtension(EXT, 'Issabel');
  const nothingWritten = () => {
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(dbm.insertAuditLog).not.toHaveBeenCalled();
  };
  // A queued live answer a test did not consume must not leak into the next test (clearAllMocks keeps the queue).
  afterEach(() => mocked(liveEndpointDetail).mockReset());

  test('repairs once, with the PBX flavour it was given, and records the attempt under the guard', async () => {
    repairable();
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await readiness.reconcileSharedExtension(EXT, 'Issabel', { actorExt: EXT, actorUserId: 7 })).toEqual(REPAIRED);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, 'Issabel', { fixCodecs: false });
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(confPath, 'utf8')).toContain('; 100w\n[100w]\n');
    // One audit row: the trigger says a guard repaired it, not a browser request.
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    expect(auditRow()).toMatchObject({ actorExt: EXT, actorUserId: 7, entityId: EXT, summary: 'shared-extension repair: sidecar' });
    expect(JSON.parse(auditRow().detail as string)).toMatchObject({ trigger: 'shared-guard', provisioning: 'sidecar' });

    // The sidecar exists now: the next check stops at the block and reads nothing else.
    const reads = mocked(liveEndpointDetail).mock.calls.length;
    expect(await reconcile()).toEqual({ repaired: false });
    expect(mocked(liveEndpointDetail).mock.calls.length).toBe(reads);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
  });

  test('the attempt is recorded without an actor when the caller named none', async () => {
    repairable();
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await reconcile()).toEqual(REPAIRED);
    expect(auditRow()).toMatchObject({ actorExt: null, actorUserId: null });
  });

  test('shadow mode: { repaired: false }, and nothing is read', async () => {
    process.env.OPDESK_SHADOW = '1';
    repairable();
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await reconcile()).toEqual({ repaired: false });
    expect(dbm.getSetting).not.toHaveBeenCalled();
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expect(endpointContacts).not.toHaveBeenCalled();
    nothingWritten();
  });

  test('WEBRTC_AUTO_PROVISION=false: { repaired: false }, and Asterisk is not read', async () => {
    settings.WEBRTC_AUTO_PROVISION = 'false';
    repairable();
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await reconcile()).toEqual({ repaired: false });
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expect(endpointContacts).not.toHaveBeenCalled();
    nothingWritten();
  });

  test('an extension that has a sidecar: { repaired: false }, and Asterisk is not read', async () => {
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext === '100w' ? READY_DETAIL() : LIVE_PLAIN) }));
    mocked(endpointContacts).mockResolvedValue(DESK);
    expect(await readiness.ensureExtensionWebrtc({ extension: EXT, pbx: 'Issabel' })).toMatchObject({ provisioning: 'sidecar' });
    jest.clearAllMocks();
    readiness.resetProvisioningState();
    // The main endpoint is WebRTC again and the desk phone is still there: the sidecar stands, nothing is written.
    mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL());
    expect(await reconcile()).toEqual({ repaired: false });
    expect(liveEndpointDetail).not.toHaveBeenCalled();
    expect(endpointContacts).not.toHaveBeenCalled();
    nothingWritten();
  });

  const steadyCases: Array<[string, () => void, ReturnType<typeof contact>[] | null]> = [
    ['a plain live endpoint', () => mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_PLAIN }), DESK],
    ['WebSocket-only contacts', () => mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL()), [contact(WS_URI)]],
    ['no contact', () => mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL()), []],
    ['unknown devices', () => mocked(liveEndpointDetail).mockResolvedValue(READY_DETAIL()), null],
    ['an endpoint Asterisk does not show', () => mocked(liveEndpointDetail).mockResolvedValue(null), DESK],
  ];
  test.each(steadyCases)('%s: { repaired: false }, nothing written', async (_why, live, contacts) => {
    live();
    mocked(endpointContacts).mockResolvedValue(contacts);
    expect(await reconcile()).toEqual({ repaired: false });
    nothingWritten();
    expect(fs.existsSync(confPath)).toBe(false);
  });

  test('never throws: a repair that throws is logged and recorded like a failed attempt, so the retry memory holds the next check', async () => {
    // The write and the apply succeed, and then the live re-check is lost.
    mocked(liveEndpointDetail).mockReset().mockResolvedValueOnce(READY_DETAIL()).mockRejectedValueOnce(new Error('AMI gone')).mockResolvedValue(READY_DETAIL());
    mocked(endpointContacts).mockResolvedValue(DESK);
    const errors = errorLines();
    const out = await reconcile();
    expect(out.repaired).toBe(false);
    expect(out.result).toMatchObject({ webrtc_ready: false, provisioning: 'failed', notice: { code: 'webrtc.provisionFailed', detail: 'AMI gone' } });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    expect(JSON.parse(auditRow().detail as string)).toMatchObject({ trigger: 'shared-guard', provisioning: 'failed', error: 'AMI gone' });

    // Inside the retry window the next check answers the remembered failure and writes nothing.
    expect((await reconcile()).repaired).toBe(false);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(errors).toHaveBeenCalledTimes(1);
  });

  test('never throws: a read that fails before any attempt is logged, and nothing is attempted', async () => {
    mocked(liveEndpointDetail).mockRejectedValue(new Error('AMI gone'));
    const errors = errorLines();
    expect(await reconcile()).toEqual({ repaired: false });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0][0]).toBe('WebRTC shared-extension repair for extension %s could not be decided: %s');
    nothingWritten();
  });
});

// ---------------------------------------------------------------------------

describe('setExtensionWebrtcManual', () => {
  const manual = (enabled: boolean) => readiness.setExtensionWebrtcManual(EXT, enabled, 'Issabel');
  const ensure = () => readiness.ensureExtensionWebrtc({ extension: EXT, pbx: 'Issabel' });
  /** What a toggle answers when nothing is ready but everything asked for was done. */
  const DONE: readiness.EnsureResult = { webrtc_ready: false, provisioning: 'none', notice: null, source: 'none', sidecar: null };
  const SIDE_LIVE = () => ({ ...LIVE_READY, ObjectName: '100w', DtlsCertFile: certFile });
  /** The live state of an extension with a sidecar: plain itself, the companion capable. */
  const sidecarLive = () =>
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext === '100w' ? SIDE_LIVE() : LIVE_PLAIN) }));
  /** A sidecar of the extension, as enabling it leaves it: in the file and in the astdb. */
  const withSidecar = async (): Promise<void> => {
    sidecarLive();
    mocked(endpointContacts).mockResolvedValue([contact(DESK_URI)]);
    expect(await ensure()).toMatchObject({ provisioning: 'sidecar' });
    jest.clearAllMocks();
    sidecarLive();
  };
  const file = () => fs.readFileSync(confPath, 'utf8');

  test('off, with a sidecar: the group, the reload, the astdb keys, the device list and the flag', async () => {
    await withSidecar();
    expect(await manual(false)).toEqual(DONE);
    expect(file()).not.toContain('MytellDesk browser sidecar');
    expect(writes()).toEqual([
      ['Command', { Command: 'pjsip reload' }, 15],
      ['DBDelTree', { Family: 'DEVICE', Key: '100w' }],
      ['DBGet', { Family: 'AMPUSER', Key: '100/device' }],
      ['DBPut', { Family: 'AMPUSER', Key: '100/device', Val: '100' }],
    ]);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'no');
    // The main endpoint is never written on the way out either.
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  test('off, without a sidecar: the tier-1 disable, the flag to no, no profile read', async () => {
    expect(await manual(false)).toEqual(DONE);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, false, 'Issabel', { fixCodecs: false });
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'no');
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith('Issabel');
    expect(dbm.getExtensionSipProfile).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  test('off, a chan_sip device: its rows are never written -- the companion endpoint goes, and the Desk\'s flag is back to no', async () => {
    // A chan_sip device has no endpoint Asterisk shows; enabling WebRTC gave it the companion endpoint.
    const legacyLive = () => mocked(liveEndpointDetail).mockImplementation(async (ext: string) => (ext === '100w' ? SIDE_LIVE() : null));
    mocked(dbm.getExtensionDeviceTech).mockResolvedValue('sip');
    legacyLive();
    expect(await manual(true)).toMatchObject({ provisioning: 'sidecar' });
    expect(astdb.get('AMPUSER/100/device')).toBe('100&100w');
    jest.clearAllMocks();
    legacyLive();
    expect(await manual(false)).toEqual(DONE);
    // The companion endpoint goes the way of every sidecar: the group, one reload, the astdb routing.
    expect(writes()).toEqual([
      ['Command', { Command: 'pjsip reload' }, 15],
      ['DBDelTree', { Family: 'DEVICE', Key: '100w' }],
      ['DBGet', { Family: 'AMPUSER', Key: '100/device' }],
      ['DBPut', { Family: 'AMPUSER', Key: '100/device', Val: '100' }],
    ]);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'no');
    // The rows of a chan_sip device are chan_sip options: Issabel's WebRTC-off profile (its codecs
    // blanked, the device pinned to UDP) is never written into them, and no apply runs for them.
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();

    // Without any companion endpoint (WebRTC was never on for it): nothing left to take off but
    // the astdb routing, and the flag. The rows are still never written.
    jest.clearAllMocks();
    expect(await manual(false)).toEqual(DONE);
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(dbm.getExtensionSipProfile).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'no');
    expect(writes()).toEqual([
      ['DBDelTree', { Family: 'DEVICE', Key: '100w' }],
      ['DBGet', { Family: 'AMPUSER', Key: '100/device' }],
    ]);
  });

  test('off, a refused removal: failed with the sanitized reason, the flag untouched, never a success', async () => {
    await withSidecar();
    const refused = { response: { Response: 'Error', Message: 'Permission denied' }, events: [] };
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) =>
      Promise.resolve(name === 'DBDelTree' ? refused : fakeAmi(name, params)),
    );
    const out = await manual(false);
    expect(out).toEqual({
      webrtc_ready: false,
      provisioning: 'failed',
      notice: { code: 'webrtc.provisionFailed', message: 'The browser sidecar was removed, but incoming calls could not be taken off it.', detail: 'Permission denied' },
      source: 'none',
      sidecar: null,
    });
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
  });

  test('off, a denied tier-1 write or a failed apply: failed, naming the extension and the apply command', async () => {
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    const denied = await manual(false);
    expect(denied).toMatchObject({ provisioning: 'failed', notice: { code: 'webrtc.provisionFailed', detail: DENIED } });
    expect(denied.notice?.message).toBe(`The PBX did not accept the WebRTC settings for extension ${EXT}.`);
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();

    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: true });
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'reload failed' });
    const unapplied = await manual(false);
    expect(unapplied).toMatchObject({ provisioning: 'failed', notice: { code: 'webrtc.provisionFailed', detail: 'reload failed' } });
    expect(unapplied.notice?.message).toBe(`The WebRTC settings for extension ${EXT} were saved, but the PBX did not apply them. Run 'fwconsole reload'.`);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'no'); // the write succeeded
  });

  test('on, with a sidecar: the sidecar branch, although no device is registered now', async () => {
    await withSidecar();
    const text = file();
    const out = await manual(true);
    expect(out).toEqual({
      webrtc_ready: true,
      provisioning: 'sidecar',
      notice: null,
      source: 'live',
      sidecar: { extension: '100w', secret: expect.stringMatching(/^[A-Za-z0-9]{24}$/) },
    });
    expect(file()).toBe(text);
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(writes().map((c) => c[0])).toEqual(['DBGet', 'DBGet', 'DBGet', 'DBGet', 'DBGet']);
  });

  test('on, a denied tier-1 write or a failed apply names the extension, the apply command and the reason', async () => {
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    const denied = await manual(true);
    expect(denied).toMatchObject({ provisioning: 'failed', notice: { code: 'webrtc.provisionFailed', detail: DENIED } });
    expect(denied.notice?.message).toBe(`The PBX did not accept the WebRTC settings for extension ${EXT}.`);
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();

    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: true });
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'reload failed' });
    const unapplied = await manual(true);
    expect(unapplied).toMatchObject({ provisioning: 'failed', notice: { code: 'webrtc.provisionFailed', detail: 'reload failed' } });
    expect(unapplied.notice?.message).toBe(`The WebRTC settings for extension ${EXT} were saved, but the PBX did not apply them. Run 'fwconsole reload'.`);
  });

  test('on, a ready live endpoint: ready, and nothing is written', async () => {
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_READY, DtlsCertFile: certFile });
    expect(await manual(true)).toEqual({ webrtc_ready: true, provisioning: 'ready', notice: null, source: 'live', sidecar: null });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    expect(fs.existsSync(confPath)).toBe(false);
  });

  test.each([
    ['a desk phone or mobile app', [contact(DESK_URI, 'Yealink T42S 66.84.0.25')]],
    ['unknown devices', null],
  ])('on, %s: the sidecar, and the main endpoint is never written', async (_why, contacts) => {
    sidecarLive();
    mocked(endpointContacts).mockResolvedValue(contacts);
    expect(await manual(true)).toMatchObject({
      webrtc_ready: true,
      provisioning: 'sidecar',
      sidecar: { extension: '100w', secret: expect.stringMatching(/^[A-Za-z0-9]{24}$/) },
    });
    expect(file()).toContain('; 100w\n[100w]\n');
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'sidecar');
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  test.each([
    ['no contact', []],
    ['WebSocket-only contacts', [contact(WS_URI, 'SIP.js/0.21.1')]],
  ])('on, %s: the endpoint itself is converted (tier 1)', async (_why, contacts) => {
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_PLAIN });
    mocked(endpointContacts).mockResolvedValue(contacts);
    expect(await manual(true)).toMatchObject({ webrtc_ready: false, provisioning: 'pending_apply', sidecar: null });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: false });
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith(EXT, 'yes');
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith('Issabel');
    expect(fs.existsSync(confPath)).toBe(false);
    expect(writes()).toEqual([]);
  });

  test('the codec fix follows the live Allow list, as in the automatic path', async () => {
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_PLAIN, Allow: '(gsm|g729)' });
    await manual(true);
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: true, codecs: WIDE });
  });

  test('shadow mode: blocked, and nothing is read or written', async () => {
    process.env.OPDESK_SHADOW = '1';
    try {
      expect(await manual(true)).toEqual({
        webrtc_ready: false,
        provisioning: 'blocked',
        notice: { code: 'webrtc.shadow', message: expect.stringContaining('shadow mode') },
        source: 'none',
        sidecar: null,
      });
      expect(await manual(false)).toMatchObject({ provisioning: 'blocked' });
      expect(liveEndpointDetail).not.toHaveBeenCalled();
      expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
      expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
      expect(writes()).toEqual([]);
      expect(fs.existsSync(confPath)).toBe(false);
    } finally {
      delete process.env.OPDESK_SHADOW;
    }
  });

  test('WEBRTC_AUTO_PROVISION=false stops the automatic path, not the manual one', async () => {
    settings.WEBRTC_AUTO_PROVISION = 'false';
    expect(await ensure()).toMatchObject({ provisioning: 'disabled' });
    expect(await manual(true)).toMatchObject({ provisioning: 'pending_apply' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    // The same for a shared extension: its sidecar is created on request.
    readiness.resetProvisioningState();
    sidecarLive();
    mocked(endpointContacts).mockResolvedValue([contact(DESK_URI)]);
    expect(await ensure()).toMatchObject({ provisioning: 'disabled' });
    expect(await manual(true)).toMatchObject({ provisioning: 'sidecar' });
    expect(file()).toContain('; 100w\n');
  });

  test('a remembered failure of the automatic path does not suppress the manual attempt', async () => {
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    expect(await ensure()).toMatchObject({ provisioning: 'failed' });
    expect(await ensure()).toMatchObject({ provisioning: 'failed' }); // answered from the memory
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: true });
    expect(await manual(true)).toMatchObject({ provisioning: 'pending_apply' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(2);
  });

  test('a toggle that switched WebRTC off forgets the remembered failure', async () => {
    mocked(dbm.writeExtensionWebrtc).mockResolvedValueOnce({ ok: false, error: DENIED });
    expect(await ensure()).toMatchObject({ provisioning: 'failed' });
    expect(await manual(false)).toEqual(DONE);
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'Yes' });
    expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'ready' });
  });

  test('shares the in-flight map: a config request during a toggle awaits the toggle instead of writing again', async () => {
    // Asterisk keeps showing the plain endpoint until the write has landed.
    let live: Record<string, string> = { ...LIVE_PLAIN };
    mocked(liveEndpointDetail).mockImplementation(async () => ({ ...live }));
    let release!: (value: { ok: true }) => void;
    mocked(dbm.writeExtensionWebrtc).mockImplementation(
      () =>
        new Promise<{ ok: true }>((resolve) => {
          release = resolve;
        }),
    );
    const toggle = readiness.setExtensionWebrtcManual(EXT, true, 'Issabel');
    const config = readiness.ensureExtensionWebrtc({ extension: EXT, pbx: 'Issabel' });
    for (let i = 0; i < 400 && mocked(dbm.writeExtensionWebrtc).mock.calls.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    live = { ...LIVE_READY, DtlsCertFile: '', DtlsAutoGenerateCert: 'Yes' };
    release({ ok: true });
    expect(await toggle).toMatchObject({ webrtc_ready: true, provisioning: 'provisioned' });
    expect(await config).toMatchObject({ webrtc_ready: true, provisioning: 'provisioned' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
  });

  test('the audit row of a manual attempt is labelled as the toggle, and never carries the secret', async () => {
    sidecarLive();
    mocked(endpointContacts).mockResolvedValue([contact(DESK_URI)]);
    const out = await manual(true);
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    const [action, entityType, opts] = mocked(dbm.insertAuditLog).mock.calls[0] as [string, string, Record<string, unknown>];
    expect([action, entityType]).toEqual(['update', 'extension']);
    expect(opts).toMatchObject({ actorExt: null, actorUserId: null, entityId: EXT, summary: 'manual WebRTC toggle: sidecar' });
    expect(JSON.parse(opts.detail as string)).toEqual({
      trigger: 'webrtc-toggle',
      extension: EXT,
      provisioning: 'sidecar',
      source: 'live',
      notice: null,
      error: null,
    });
    expect(String(opts.detail)).not.toContain(out.sidecar?.secret);
  });

  test('a failed manual enable is a failure with the reason, and no flag', async () => {
    mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: false, error: DENIED });
    expect(await manual(true)).toMatchObject({
      provisioning: 'failed',
      notice: { code: 'webrtc.provisionFailed', detail: DENIED },
      sidecar: null,
    });
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    // A sidecar that cannot be written is a failure by its stage, never a success.
    jest.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('EACCES'));
    mocked(endpointContacts).mockResolvedValue([contact(DESK_URI)]);
    readiness.resetProvisioningState();
    const out = await manual(true);
    expect(out).toMatchObject({ provisioning: 'failed', notice: { code: 'webrtc.provisionFailed' } });
    expect(out.notice?.message).toBe('The browser sidecar could not be written into the PBX configuration.');
    expect(out.notice?.detail).toContain('cannot write');
  });
});

// ---------------------------------------------------------------------------
// 1.3.0: whose WebSocket the browser registers on, the width of the audio, the quiet line
// ---------------------------------------------------------------------------

describe('the SIP WebSocket server (1.3.0)', () => {
  const ensure = (over: Partial<readiness.EnsureInput> = {}) => readiness.ensureExtensionWebrtc({ extension: EXT, pbx: 'Issabel', ...over });
  const cli = (lines: string[]) => ({ response: { Response: 'Success', Message: 'Command output follows', Output: lines }, events: [] });
  const moduleLine = (status: string) =>
    `res_pjsip_transport_websocket.so PJSIP WebSocket Transport Support        0          ${status}          core`;

  test('the module listing is read: running, not running, or no module at all', () => {
    expect(readiness.parseWebsocketModuleState(moduleLine('Running'))).toBe('pjsip');
    expect(readiness.parseWebsocketModuleState(moduleLine('Not Running'))).toBe('other');
    expect(readiness.parseWebsocketModuleState('Module                         Description                              Use Count  Status      Support Level')).toBe('unknown');
    expect(readiness.parseWebsocketModuleState('')).toBe('unknown');
  });

  test('chan_sip serves the WebSocket: blocked, with the installer as the way out, and nothing written', async () => {
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) =>
      name === 'Command' && params.Command === READ_COMMANDS[0] ? cli([moduleLine('Not Running')]) : fakeAmi(name, params),
    );
    const out = await ensure();
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'blocked', source: 'live', sidecar: null });
    expect(out.notice?.code).toBe('webrtc.websocketServer');
    expect(out.notice?.message).toContain('Run the MytelDesk installer again');
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(fs.existsSync(confPath)).toBe(false);
    expect(writes()).toEqual([]);
  });

  test('a ready endpoint answers blocked as well: no browser can register on it there', async () => {
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_READY });
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) =>
      name === 'Command' && params.Command === READ_COMMANDS[0] ? cli([moduleLine('Not Running')]) : fakeAmi(name, params),
    );
    expect(await ensure()).toMatchObject({ webrtc_ready: false, provisioning: 'blocked', notice: { code: 'webrtc.websocketServer' } });
  });

  test('the manual toggle answers blocked as well: nothing is written for a browser that cannot register', async () => {
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) =>
      name === 'Command' && params.Command === READ_COMMANDS[0] ? cli([moduleLine('Not Running')]) : fakeAmi(name, params),
    );
    const out = await readiness.setExtensionWebrtcManual(EXT, true, 'Issabel');
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'blocked', notice: { code: 'webrtc.websocketServer' } });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(fs.existsSync(confPath)).toBe(false);
  });

  test('shadow mode still answers about itself, and PJSIP running is no answer at all', async () => {
    process.env.OPDESK_SHADOW = 'true';
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) =>
      name === 'Command' && params.Command === READ_COMMANDS[0] ? cli([moduleLine('Not Running')]) : fakeAmi(name, params),
    );
    expect(await ensure()).toMatchObject({ provisioning: 'blocked', notice: { code: 'webrtc.shadow' } });
    delete process.env.OPDESK_SHADOW;
    readiness.resetProvisioningState();
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) =>
      name === 'Command' && params.Command === READ_COMMANDS[0] ? cli([moduleLine('Running')]) : fakeAmi(name, params),
    );
    const out = await ensure();
    expect(out.provisioning).not.toBe('blocked');
    expect(out.notice?.code).not.toBe('webrtc.websocketServer');
  });
});

describe('the codecs of a browser endpoint (1.3.0)', () => {
  const ensure = (over: Partial<readiness.EnsureInput> = {}) => readiness.ensureExtensionWebrtc({ extension: EXT, pbx: 'Issabel', ...over });
  const cli = (lines: string[]) => ({ response: { Response: 'Success', Message: 'Command output follows', Output: lines }, events: [] });
  /** `core show codecs audio` of Asterisk 18.23.1 on Issabel, as the owner's host prints it (format, type, name, codec name, description). */
  const codecListing = (codecs: string[]) => codecs.map((codec, index) => `${String(index + 2).padStart(8)} audio ${codec.padEnd(12)} ${codec.padEnd(16)} (${codec})`);
  const ASTERISK = ['adpcm', 'alaw', 'g722', 'g726', 'gsm', 'ilbc', 'lpc10', 'opus', 'speex', 'ulaw'];
  /** The AMI as before, plus Asterisk's codec listing (null: the listing cannot be read). */
  const asteriskWith = (codecs: string[] | null) =>
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) =>
      name === 'Command' && params.Command === READ_COMMANDS[1] ? (codecs ? cli(codecListing(codecs)) : null) : fakeAmi(name, params),
    );
  const block = () => String(fs.readFileSync(confPath, 'utf8'));
  const reloads = () => writes().filter((c) => c[0] === 'Command' && c[1]?.Command === 'pjsip reload').length;
  /** How many times one read-only CLI listing was asked for. */
  const reads = (command: string) => (amiAction as jest.Mock).mock.calls.filter((c) => c[1]?.Command === command).length;
  /** A WebRTC-ready live endpoint (the certificate of the temp directory) with this Allow list. */
  const READY_LIVE = (allow: string) => ({ ...LIVE_READY, DtlsCertFile: certFile, Allow: allow });
  /** AMI shows nothing of the main endpoint (a chan_sip device) and the sidecar as WebRTC-ready. */
  const sidecarIsLive = () =>
    mocked(liveEndpointDetail).mockImplementation(async (ext: string) => (ext === '100w' ? { ...READY_LIVE(LIVE_READY.Allow), ObjectName: '100w' } : null));
  const chanSipDevice = () => mocked(dbm.getExtensionDeviceTech).mockResolvedValue('sip');

  test('the list the Desk writes: wideband first, each codec only when Asterisk has it', () => {
    expect(readiness.browserCodecList(null)).toEqual(['ulaw', 'alaw', 'g722', 'opus']);
    expect(readiness.browserCodecList([])).toEqual(['ulaw', 'alaw', 'g722', 'opus']);
    expect(readiness.browserCodecList(ASTERISK)).toEqual(['opus', 'g722', 'ulaw', 'alaw']);
    expect(readiness.browserCodecList(['alaw', 'ulaw', 'opus'])).toEqual(['opus', 'ulaw', 'alaw']);
    expect(readiness.browserCodecList(['alaw', 'ulaw', 'g729'])).toEqual(['ulaw', 'alaw']);
  });

  test("an endpoint's own list keeps every codec, with the wideband ones Asterisk has in front", () => {
    expect(readiness.widebandFirst(['ulaw', 'alaw', 'gsm', 'opus', 'g729'], ASTERISK)).toEqual(['opus', 'ulaw', 'alaw', 'gsm', 'g729']);
    expect(readiness.widebandFirst(['ulaw', 'alaw', 'gsm'], ASTERISK)).toEqual(['ulaw', 'alaw', 'gsm']);
    expect(readiness.widebandFirst(['ulaw', 'g722', 'opus'], ASTERISK)).toEqual(['g722', 'opus', 'ulaw']);
    // Nothing is known about Asterisk's codecs, or none of the wideband ones is there: the list stays.
    expect(readiness.widebandFirst(['ulaw', 'alaw', 'opus'], null)).toEqual(['ulaw', 'alaw', 'opus']);
    expect(readiness.widebandFirst(['ulaw', 'alaw', 'opus'], ['ulaw', 'alaw'])).toEqual(['ulaw', 'alaw', 'opus']);
    expect(readiness.codecsOutdated(['ulaw', 'alaw', 'gsm', 'opus'], ASTERISK)).toBe(true);
    expect(readiness.codecsOutdated(['opus', 'ulaw', 'alaw', 'gsm'], ASTERISK)).toBe(false);
    expect(readiness.codecsOutdated(['ulaw', 'alaw'], null)).toBe(false);
  });

  test('the listing is read as Asterisk 18 prints it and as a newer one might', () => {
    // The owner's Asterisk 18.23.1 (2026-12-03): format, type, name, codec name, description.
    const asterisk18 = ['format  type  name           codec name       description', '-------------------------------------------------------------------------------',
                        '       4 audio alaw         alaw             (G.711 a-law)', '      24 audio g722         g722             (G722)',
                        '      29 audio opus         opus             (Opus Codec)', '       3 audio ulaw         ulaw             (G.711 u-law)'].join('\n');
    expect(readiness.parseAudioCodecs(asterisk18)).toEqual(['alaw', 'g722', 'opus', 'ulaw']);
    // With rate and channels behind the name, and a name that carries them itself.
    expect(readiness.parseAudioCodecs('audio    opus       48000/2   (Opus Codec)\naudio    g722/16000/1 (G722)\naudio    ulaw       8000/1    (G.711 u-law)')).toEqual(['opus', 'g722', 'ulaw']);
    expect(readiness.parseAudioCodecs('')).toEqual([]);
  });

  test('the codec listing is read once and reused', async () => {
    asteriskWith(ASTERISK);
    expect(await readiness.asteriskAudioCodecs()).toEqual(ASTERISK);
    expect(await readiness.asteriskAudioCodecs()).toEqual(ASTERISK);
    expect(reads(READ_COMMANDS[1])).toBe(1);
    readiness.resetProvisioningState();
    expect(await readiness.asteriskAudioCodecs()).toEqual(ASTERISK);
    expect(reads(READ_COMMANDS[1])).toBe(2);
    asteriskWith(null);
    readiness.resetProvisioningState();
    expect(await readiness.asteriskAudioCodecs()).toBeNull();
  });

  test('a sidecar is written with the wideband-first list Asterisk can carry', async () => {
    asteriskWith(['alaw', 'g722', 'gsm', 'opus', 'ulaw']);
    chanSipDevice();
    sidecarIsLive();
    expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'sidecar' });
    expect(block()).toContain('allow=opus,g722,ulaw,alaw\n');
  });

  test('without a fact about the codecs the sidecar keeps the list of before, and is rewritten once Asterisk is known', async () => {
    // A Desk that has not read Asterisk's codecs: the list of before is the one it has.
    sidecar.setSidecarCodecs(['ulaw', 'alaw', 'g722', 'opus']);
    asteriskWith(null);
    chanSipDevice();
    sidecarIsLive();
    expect(await ensure()).toMatchObject({ provisioning: 'sidecar' });
    expect(block()).toContain('allow=ulaw,alaw,g722,opus\n');
    expect(reloads()).toBe(1);

    jest.clearAllMocks();
    readiness.resetProvisioningState();
    asteriskWith(ASTERISK);
    expect(await ensure()).toMatchObject({ provisioning: 'sidecar' });
    expect(block()).toContain('allow=opus,g722,ulaw,alaw\n');
    expect(block()).not.toContain('allow=ulaw,alaw,g722,opus\n');
    expect(reloads()).toBe(1);

    // The steady state: the same answer again writes nothing and reloads nothing.
    jest.clearAllMocks();
    readiness.resetProvisioningState();
    expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'sidecar' });
    expect(reloads()).toBe(0);
  });

  test('a moment without the codec listing (the Manager interface does not answer): an existing sidecar keeps its list, nothing is written or reloaded', async () => {
    asteriskWith(ASTERISK);
    chanSipDevice();
    sidecarIsLive();
    expect(await ensure()).toMatchObject({ provisioning: 'sidecar' });
    const written = block();
    expect(written).toContain(`allow=${WIDE}\n`);
    // Asterisk was just restarted: the listing cannot be read. The narrowband-first list of before
    // must not go over the wideband-first one in the file.
    jest.clearAllMocks();
    readiness.resetProvisioningState();
    asteriskWith(null);
    const rename = jest.spyOn(fs.promises, 'rename');
    expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'sidecar' });
    expect(block()).toBe(written);
    expect(rename).not.toHaveBeenCalled();
    expect(reloads()).toBe(0);
    // Still unknown on the next request: still nothing.
    jest.clearAllMocks();
    readiness.resetProvisioningState();
    expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'sidecar' });
    expect(block()).toBe(written);
    expect(reloads()).toBe(0);
    expect(rename).not.toHaveBeenCalled();
    // The listing is read again: the sidecar has the list already, so nothing changes.
    jest.clearAllMocks();
    readiness.resetProvisioningState();
    asteriskWith(ASTERISK);
    expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'sidecar' });
    expect(block()).toBe(written);
    expect(reloads()).toBe(0);
  });

  test('while the codec listing cannot be read no endpoint is converted: unknown, nothing written, and the next request asks again', async () => {
    asteriskWith(null);
    const narrowbandFirst = { ...LIVE_PLAIN, Allow: '(ulaw|alaw|gsm|opus|g729)' };
    mocked(liveEndpointDetail).mockResolvedValue(narrowbandFirst);
    const out = await ensure();
    expect(out).toEqual({
      webrtc_ready: false,
      provisioning: 'unknown',
      notice: {
        code: 'webrtc.unknown',
        message: 'The audio codecs of Asterisk could not be read, so WebRTC was not enabled automatically.',
      },
      source: 'live',
      sidecar: null,
    });
    // A conversion written now would stay narrowband-first for good, a ready endpoint never being rewritten.
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);
    // Not an attempt: no audit row, and nothing remembered.
    expect(dbm.insertAuditLog).not.toHaveBeenCalled();
    // Asterisk answers the listing again: the very next request converts, wideband first.
    asteriskWith(ASTERISK);
    mocked(liveEndpointDetail).mockResolvedValueOnce(narrowbandFirst).mockResolvedValue(READY_LIVE('(opus|ulaw|alaw|gsm|g729)'));
    expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'provisioned' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: true, codecs: 'opus,ulaw,alaw,gsm,g729' });
    // The same on the database fallback path: no conversion without the codecs either.
    jest.clearAllMocks();
    readiness.resetProvisioningState();
    asteriskWith(null);
    mocked(liveEndpointDetail).mockResolvedValue(null);
    expect(await ensure()).toMatchObject({ webrtc_ready: false, provisioning: 'unknown', source: 'database', notice: { code: 'webrtc.unknown' } });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
  });

  test('a listing that told nothing is not kept: the next request reads it again', async () => {
    asteriskWith(null);
    expect(await readiness.asteriskAudioCodecs()).toBeNull();
    expect(await readiness.asteriskAudioCodecs()).toBeNull();
    expect(reads(READ_COMMANDS[1])).toBe(2);
    // Asterisk answers in the same minute: the next read has it, without a cached null in the way.
    asteriskWith(ASTERISK);
    expect(await readiness.asteriskAudioCodecs()).toEqual(ASTERISK);
    expect(reads(READ_COMMANDS[1])).toBe(3);
    expect(await readiness.asteriskAudioCodecs()).toEqual(ASTERISK);
    expect(reads(READ_COMMANDS[1])).toBe(3); // a reading that told something is reused
  });

  test('an endpoint without a browser codec gets the list for the codecs Asterisk has', async () => {
    asteriskWith(ASTERISK);
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_PLAIN, Allow: '(gsm|g729)' });
    await ensure();
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: true, codecs: 'opus,g722,ulaw,alaw' });
  });

  test('without a fact about the codecs the manual toggle still writes, and writes the one of before', async () => {
    // The automatic path waits for the listing (no endpoint is converted without it); the administrator asked for the change.
    asteriskWith(null);
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_PLAIN, Allow: '(gsm|g729)' });
    expect(await readiness.setExtensionWebrtcManual(EXT, true, 'Issabel')).toMatchObject({ provisioning: 'pending_apply' });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: true });
  });

  test("a narrowband-first list with a browser codec is rewritten with the wideband ones in front, and nothing lost", async () => {
    asteriskWith(ASTERISK);
    mocked(liveEndpointDetail).mockResolvedValue({ ...LIVE_PLAIN, Allow: '(ulaw|alaw|gsm|opus|g729)' });
    await ensure();
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith(EXT, true, 'Issabel', { fixCodecs: true, codecs: 'opus,ulaw,alaw,gsm,g729' });
  });

  test("a ready WebSocket endpoint is the administrator's: its codec list is left as it is, narrowband first or not", async () => {
    // The owner's order of 2026-12-03: an extension that is a WebSocket endpoint already stays as it is,
    // so that nothing the Desk does can tell on the quality of its calls. Nothing is written or applied.
    asteriskWith(ASTERISK);
    mocked(liveEndpointDetail).mockResolvedValue(READY_LIVE('(ulaw|alaw|gsm|opus|g729)'));
    mocked(endpointContacts).mockResolvedValue([contact(WS_URI)]);
    expect(await ensure()).toEqual({ webrtc_ready: true, provisioning: 'ready', notice: null, source: 'live', sidecar: null });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(writes()).toEqual([]);

    // With provisioning switched off as well: ready without a read of the devices, without a write.
    jest.clearAllMocks();
    readiness.resetProvisioningState();
    process.env.WEBRTC_AUTO_PROVISION = 'false';
    try {
      expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'ready' });
      expect(endpointContacts).not.toHaveBeenCalled();
      expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    } finally {
      delete process.env.WEBRTC_AUTO_PROVISION;
    }

    // An extension with a sidecar answers the sidecar: its codecs are the sidecar tier's to write.
    readiness.resetProvisioningState();
    fs.writeFileSync(confPath, `${sidecar.SIDECAR_BEGIN}\n; ${EXT}w\n${sidecar.SIDECAR_END}\n`);
    expect(await ensure()).toMatchObject({ provisioning: 'sidecar' });
    expect(String(fs.readFileSync(confPath, 'utf8'))).toContain('allow=opus,g722,ulaw,alaw\n');
  });

  test('a busy line makes the provisioning pending, not failed, and the answer is remembered', async () => {
    asteriskWith(ASTERISK);
    mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: false, error: 'calls are active', deferred: true });
    const out = await ensure();
    expect(out).toMatchObject({
      webrtc_ready: false,
      provisioning: 'pending_apply',
      notice: { code: 'webrtc.busyLine' },
      sidecar: null,
    });
    expect(out.notice?.message).toContain('Calls are active');
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    // Inside the retry window the answer is the remembered one: nothing is written again.
    await ensure();
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledTimes(1);
    expect(reloadAsteriskSipDetail).toHaveBeenCalledTimes(1);
  });
});
