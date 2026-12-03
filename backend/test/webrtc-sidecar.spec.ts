/**
 * services/webrtc-sidecar: the Desk's block in the PJSIP custom configuration (render, parse,
 * upsert, remove, the atomic replace), the secret, the astdb device lists, the AMI sequences of
 * provisioning and removal, and the tier selection of the real readiness module.
 *
 * The configuration file is a file in a fresh temp directory (OPDESK_PJSIP_CUSTOM_CONF): nothing
 * here touches the real path. No database, no AMI, no host command: db-manager, dialplan and
 * sip-push are mocked, and the astdb is a map behind the AMI mock.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../src/db/db-manager', () => ({
  getSetting: jest.fn(async (_key: string, fallback: string | null = null) => fallback),
  getExtensionSipProfile: jest.fn(),
  getExtensionDialContext: jest.fn(),
  getPbxDefaultCodecs: jest.fn(async () => ['ulaw', 'alaw']),
  writeExtensionWebrtc: jest.fn(async () => ({ ok: true })),
  setUsersWebrtcFlag: jest.fn(async () => true),
  insertAuditLog: jest.fn(async () => true),
  getExtensionsWithWebrtcFromUsers: jest.fn(async () => [{ extension: '2', name: 'Ann', webrtc: 'no' }]),
  ISSABEL_DTLS_CERTIFICATE: '/etc/asterisk/keys/asterisk.pem',
}));
jest.mock('../src/services/dialplan', () => ({ reloadAsteriskSipDetail: jest.fn() }));
jest.mock('../src/services/sip-push', () => ({ amiAction: jest.fn(), liveEndpointDetail: jest.fn(), endpointContacts: jest.fn() }));
// core/audit, which the readiness module loads for its audit row, imports principalOf.
jest.mock('../src/core/security', () => ({ principalOf: () => null }));

import { setLogLevel } from '../src/core/logger';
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
/** The AMI calls that change anything: every call but the two read-only listings. */
const writes = () =>
  (amiAction as jest.Mock).mock.calls.filter((c) => !(c[0] === 'Command' && READ_COMMANDS.includes(String(c[1]?.Command))));
const BEGIN = sidecar.SIDECAR_BEGIN;
const END = sidecar.SIDECAR_END;
const PEM = '/etc/asterisk/keys/asterisk.pem';
const SECRET_24 = expect.stringMatching(/^[A-Za-z0-9]{24}$/);

// ---------------------------------------------------------------------------
// The AMI of Asterisk 20 for the four actions the sidecar uses, over a map
// ---------------------------------------------------------------------------

/** astdb behind the AMI mock: `${Family}/${Key}` -> Val */
const astdb = new Map<string, string>();

type AmiResult = { response: Record<string, string | string[]>; events: Array<Record<string, string>> };

function fakeAmi(name: string, params: Record<string, string>): AmiResult {
  const id = '1';
  if (name === 'DBGet') {
    const val = astdb.get(`${params.Family}/${params.Key}`);
    if (val === undefined) return { response: { Response: 'Error', ActionID: id, Message: 'Key not found' }, events: [] };
    return {
      response: { Response: 'Success', ActionID: id, EventList: 'start', Message: 'Result will follow' },
      events: [{ Event: 'DBGetResponse', ActionID: id, Family: params.Family, Key: params.Key, Val: val }],
    };
  }
  if (name === 'DBPut') {
    astdb.set(`${params.Family}/${params.Key}`, params.Val);
    return { response: { Response: 'Success', ActionID: id, Message: 'Updated database successfully' }, events: [] };
  }
  if (name === 'DBDelTree') {
    for (const key of [...astdb.keys()]) if (key.startsWith(`${params.Family}/${params.Key}`)) astdb.delete(key);
    return { response: { Response: 'Success', ActionID: id, Message: 'Key deleted' }, events: [] };
  }
  if (name === 'Command') {
    return {
      response: {
        Response: 'Success',
        ActionID: id,
        Message: 'Command output follows',
        ...(params.Command === READ_COMMANDS[1] ? { Output: CODEC_LISTING } : {}),
      },
      events: [{ Event: 'CommandOutput', ActionID: id, Output: params.Command }],
    };
  }
  return { response: { Response: 'Error', ActionID: id, Message: 'Action not found' }, events: [] };
}

const REFUSED: AmiResult = { response: { Response: 'Error', ActionID: '1', Message: 'Permission denied' }, events: [] };
/** The fake AMI, but every call of `action` answers `instead` (undefined = nothing at all). */
function refusing(action: string, instead: AmiResult | null = REFUSED) {
  return (name: string, params: Record<string, string>): Promise<AmiResult | null> =>
    Promise.resolve(name === action ? instead : fakeAmi(name, params));
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FOREIGN_BEFORE = '# maintained by hand\n[foreign-endpoint]\ntype=endpoint\n\n';
const FOREIGN_AFTER = '\n[another-endpoint]\ntype=endpoint\n';

const ANN: sidecar.SidecarGroup = { extension: '2', secret: 'fixture-ann', calleridName: 'Ann', context: 'from-internal', mailboxes: '2@device' };
const BOB: sidecar.SidecarGroup = { extension: '6002', secret: 'fixture-bob', calleridName: 'Bob', context: 'from-internal', mailboxes: '6002@device' };
const OPTS = { displayName: 'Ann', context: 'from-internal', mailboxes: '2@device' };

/** A file with foreign lines around a block that holds exactly these rendered groups. */
function withBlock(groups: string[]): string {
  return `${FOREIGN_BEFORE}${BEGIN}\n${groups.join('')}${END}\n${FOREIGN_AFTER}`;
}

// The EndpointDetail of AMI PJSIPShowEndpoint, as Asterisk 20 on Issabel answers it. The
// certificate is a file in a fresh temp directory: nothing here relies on a path of the machine
// the suite runs on.
const MAIN_PLAIN: Record<string, string> = {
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
let MAIN_READY: Record<string, string>;
let SIDECAR_LIVE: Record<string, string>;

const DESK_PHONE = { id: 'p1', uri: 'sip:2@10.0.0.9:5060;transport=udp', user_agent: 'Yealink T42S 66.84.0.25', expires: 3600 };
const WS_CONTACT = { id: 'c1', uri: 'sip:jesd58h7@127.0.0.1:39480;transport=ws;x-ast-orig-host=6as8g8oscmdr.invalid:0', user_agent: 'SIP.js/0.21.1', expires: 600 };

// ---------------------------------------------------------------------------
// The temporary configuration file
// ---------------------------------------------------------------------------

let tmpDir = '';
let certDir = '';
let confPath = '';

beforeAll(() => {
  setLogLevel('CRITICAL');
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opdesk-webrtc-sidecar-'));
  confPath = path.join(tmpDir, 'pjsip_custom.conf');
  process.env.OPDESK_PJSIP_CUSTOM_CONF = confPath;
  certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opdesk-webrtc-sidecar-keys-'));
  const certFile = path.join(certDir, 'asterisk.pem');
  fs.writeFileSync(certFile, 'not a real certificate: only that it is readable matters here\n');
  MAIN_READY = { ...MAIN_PLAIN, MediaEncryption: 'dtls', IceSupport: 'true', UseAvpf: 'true', RtcpMux: 'true', Transport: '', DtlsCertFile: certFile };
  SIDECAR_LIVE = { ...MAIN_READY, ObjectName: '2w' };
});

afterAll(() => {
  delete process.env.OPDESK_PJSIP_CUSTOM_CONF;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(certDir, { recursive: true, force: true });
});

beforeEach(() => {
  jest.clearAllMocks();
  // No file (recursive: a test may have left a directory at the path), an empty astdb.
  fs.rmSync(confPath, { force: true, recursive: true });
  astdb.clear();
  mocked(amiAction).mockImplementation(fakeAmi);
  mocked(dbm.getExtensionDialContext).mockResolvedValue({ context: 'from-internal', mailboxes: '2@device' });
  mocked(dbm.getExtensionsWithWebrtcFromUsers).mockResolvedValue([{ extension: '2', name: 'Ann', webrtc: 'no' }]);
  mocked(dbm.writeExtensionWebrtc).mockResolvedValue({ ok: true });
  mocked(dbm.setUsersWebrtcFlag).mockResolvedValue(true);
  mocked(dbm.insertAuditLog).mockResolvedValue(true);
  mocked(reloadAsteriskSipDetail).mockResolvedValue({ ok: true, error: null });
  // The live state: a plain main endpoint, a capable sidecar.
  mocked(liveEndpointDetail).mockImplementation(async (ext: string) => ({ ...(ext.endsWith('w') ? SIDECAR_LIVE : MAIN_PLAIN) }));
  mocked(endpointContacts).mockResolvedValue([]);
  readiness.resetProvisioningState();
});

afterEach(() => jest.restoreAllMocks());

const fileText = () => fs.readFileSync(confPath, 'utf8');
const passwordLine = (text: string) => /^password=([A-Za-z0-9]*)$/m.exec(text)?.[1];

// ---------------------------------------------------------------------------

describe('sidecar config block', () => {
  test('render: the group verified on Asterisk 20, key for key, and no marker line', () => {
    const text = sidecar.renderSidecarGroup(ANN);
    expect(text).toBe(
      [
        '; 2w',
        '[2w]',
        'type=endpoint',
        'context=from-internal',
        'disallow=all',
        'allow=ulaw,alaw,g722,opus',
        'ice_support=yes',
        'use_avpf=yes',
        'rtcp_mux=yes',
        'media_encryption=dtls',
        'force_rport=yes',
        'rewrite_contact=yes',
        'rtp_symmetric=yes',
        'direct_media=no',
        'dtls_setup=actpass',
        'dtls_verify=fingerprint',
        `dtls_cert_file=${PEM}`,
        `dtls_private_key=${PEM}`,
        'callerid=Ann <2>',
        'mailboxes=2@device',
        'auth=auth2w',
        'aors=2w',
        '',
        '[auth2w]',
        'type=auth',
        'auth_type=userpass',
        'username=2w',
        `password=${ANN.secret}`,
        '',
        '[2w]',
        'type=aor',
        'max_contacts=1',
        'remove_existing=yes',
        'qualify_frequency=0',
        '',
        '',
      ].join('\n'),
    );
    for (const line of ['callerid=Ann <2>', 'auth=auth2w', 'aors=2w', 'username=2w', 'max_contacts=1', 'remove_existing=yes', `dtls_cert_file=${PEM}`, `dtls_private_key=${PEM}`]) {
      expect(text.split('\n')).toContain(line);
    }
    expect(text).not.toContain(BEGIN);
    expect(text).not.toContain(END);
    // Twenty keys in the endpoint section, in the verified order, the three sections each closed by one empty line.
    const endpoint = text.split('[auth2w]')[0].split('[2w]\n')[1].split('\n\n')[0].split('\n');
    expect(endpoint[0]).toBe('type=endpoint');
    expect(endpoint).toHaveLength(20);
    expect(text.endsWith('qualify_frequency=0\n\n')).toBe(true);
  });

  test('render: a display name can never add a key or a section', () => {
    const text = sidecar.renderSidecarGroup({ ...ANN, calleridName: 'Ann\r\n[evil]\ntype=endpoint\npassword=x' });
    expect(text).toContain('callerid=Ann [evil] type=endpoint password=x <2>\n');
    expect(text).not.toContain('\n[evil]\n');
    expect(sidecar.parseSidecarConf(`${BEGIN}\n${text}${END}\n`).groups[0].calleridName).toBe('Ann [evil] type=endpoint password=x');
  });

  test('render: the caller id is in Asterisk order, the number inside the brackets (measured 2026-12-02)', () => {
    // `2 <Ann>` reached the callee as From: "2" <sip:ann@host>: the name as the number.
    expect(sidecar.sidecarCallerId('2', 'Ann')).toBe('Ann <2>');
    expect(sidecar.sidecarCallerId('2', '')).toBe('2');
    expect(sidecar.sidecarCallerId('6002', '  "Operator  2" <sales> ')).toBe('Operator 2 sales <6002>');
    const text = sidecar.renderSidecarGroup({ ...ANN, calleridName: 'Operator 2' });
    expect(text).toContain('callerid=Operator 2 <2>\n');
    // The parser reads that order, Issabel's own (`device <6002>`) and a number alone.
    const group = (callerid: string) => sidecar.parseSidecarConf(`${BEGIN}\n${text.replace('callerid=Operator 2 <2>', callerid)}${END}\n`).groups[0].calleridName;
    expect(group('callerid="Quoted Name" <2>')).toBe('Quoted Name');
    expect(group('callerid=device <6002>')).toBe('device');
    expect(group('callerid=2')).toBe('');
    // A block of an earlier build in the other order reads as the name `2`: never the user's name.
    expect(group('callerid=2 <Operator 2>')).toBe('2');
  });

  test('parse after render gives the same group back, and the file layout is the one verified', () => {
    const parsed = sidecar.parseSidecarConf(`${BEGIN}\n${sidecar.renderSidecarGroup(ANN)}${END}\n`);
    expect(parsed).toEqual({ hasBlock: true, before: '', groups: [ANN], after: '' });
    expect(sidecar.parseSidecarConf(FOREIGN_BEFORE + `${BEGIN}\n${sidecar.renderSidecarGroup(ANN)}${END}\n` + FOREIGN_AFTER)).toEqual({
      hasBlock: true,
      before: FOREIGN_BEFORE,
      groups: [ANN],
      after: FOREIGN_AFTER,
    });
  });

  test('a file with foreign lines around a block of two groups parses into exactly those groups', () => {
    const parsed = sidecar.parseSidecarConf(withBlock([sidecar.renderSidecarGroup(ANN), sidecar.renderSidecarGroup(BOB)]));
    expect(parsed.hasBlock).toBe(true);
    expect(parsed.groups).toEqual([ANN, BOB]);
    expect(parsed.before).toBe(FOREIGN_BEFORE);
    expect(parsed.after).toBe(FOREIGN_AFTER);
  });

  test('upsert replaces the group of 2, keeps 6002 and both foreign parts, and answers the input itself when nothing changes', () => {
    const text = withBlock([sidecar.renderSidecarGroup(ANN), sidecar.renderSidecarGroup(BOB)]);
    const anna = { ...ANN, calleridName: 'Anna' };
    const out = sidecar.upsertSidecarConf(text, anna);
    expect(out).not.toBe(text);
    expect(sidecar.parseSidecarConf(out)).toEqual({ hasBlock: true, before: FOREIGN_BEFORE, groups: [anna, BOB], after: FOREIGN_AFTER });
    // The other group is byte for byte what it was.
    expect(out).toContain(sidecar.renderSidecarGroup(BOB));
    expect(out.startsWith(FOREIGN_BEFORE + BEGIN + '\n; 2w\n')).toBe(true);
    expect(out.endsWith(END + '\n' + FOREIGN_AFTER)).toBe(true);
    expect(sidecar.upsertSidecarConf(out, anna)).toBe(out);
    expect(sidecar.upsertSidecarConf(text, ANN)).toBe(text);
    expect(sidecar.upsertSidecarConf(text, BOB)).toBe(text);
  });

  test('upsert inserts a new group in front of the END line and leaves the other group alone', () => {
    const text = withBlock([sidecar.renderSidecarGroup(ANN)]);
    const out = sidecar.upsertSidecarConf(text, BOB);
    expect(out).toBe(`${FOREIGN_BEFORE}${BEGIN}\n${sidecar.renderSidecarGroup(ANN)}${sidecar.renderSidecarGroup(BOB)}${END}\n${FOREIGN_AFTER}`);
  });

  test('on a text without a block it appends one at the end', () => {
    const out = sidecar.upsertSidecarConf('# foreign only\n', ANN);
    expect(out).toBe(`# foreign only\n\n${BEGIN}\n${sidecar.renderSidecarGroup(ANN)}${END}\n`);
    expect(sidecar.parseSidecarConf(out)).toEqual({ hasBlock: true, before: '# foreign only\n\n', groups: [ANN], after: '' });
    // Without a trailing newline one is added first; an empty text gets no leading blank line.
    expect(sidecar.upsertSidecarConf('# foreign only', ANN)).toBe(out);
    expect(sidecar.parseSidecarConf(sidecar.upsertSidecarConf('', ANN))).toEqual({ hasBlock: true, before: '', groups: [ANN], after: '' });
  });

  test('removeSidecarConf for 2 leaves 6002, and removes the whole block when 6002 goes too', () => {
    const two = withBlock([sidecar.renderSidecarGroup(ANN), sidecar.renderSidecarGroup(BOB)]);
    const one = sidecar.removeSidecarConf(two, '2');
    expect(one).toBe(`${FOREIGN_BEFORE}${BEGIN}\n${sidecar.renderSidecarGroup(BOB)}${END}\n${FOREIGN_AFTER}`);
    expect(sidecar.parseSidecarConf(one).groups).toEqual([BOB]);
    // The last group takes the block with it, and the blank line in front of it.
    const none = sidecar.removeSidecarConf(one, '6002');
    expect(none).toBe('# maintained by hand\n[foreign-endpoint]\ntype=endpoint\n' + FOREIGN_AFTER);
    expect(sidecar.parseSidecarConf(none)).toEqual({ hasBlock: false, before: none, groups: [], after: '' });
    // A text without that group is answered unchanged.
    expect(sidecar.removeSidecarConf(one, '2')).toBe(one);
    expect(sidecar.removeSidecarConf('# no block\n', '2')).toBe('# no block\n');
  });

  test('a BEGIN line without an END line is no block, and it is left untouched', () => {
    const stray = `# x\n${BEGIN}\n; 2w\n[2w]\ntype=endpoint\n`;
    const parsed = sidecar.parseSidecarConf(stray);
    expect(parsed.hasBlock).toBe(false);
    expect(parsed.groups).toEqual([]);
    expect(parsed.before).toBe(stray);
    expect(sidecar.removeSidecarConf(stray, '2')).toBe(stray);
    // A block is appended; the stray BEGIN line stays where it is, as foreign content.
    const out = sidecar.upsertSidecarConf(stray, ANN);
    expect(sidecar.parseSidecarConf(out)).toEqual({ hasBlock: true, before: `${stray}\n`, groups: [ANN], after: '' });
  });

  test('a stray BEGIN line before or after the block is foreign content and survives every write', () => {
    const text = `# x\n${BEGIN}\n# y\n\n${BEGIN}\n${sidecar.renderSidecarGroup(ANN)}${END}\n${BEGIN}\n`;
    const anna = { ...ANN, calleridName: 'Anna' };
    const out = sidecar.upsertSidecarConf(text, anna);
    expect(sidecar.parseSidecarConf(out).groups).toEqual([anna]);
    expect(out.startsWith(`# x\n${BEGIN}\n# y\n\n${BEGIN}\n; 2w\n`)).toBe(true);
    expect(out.endsWith(`${END}\n${BEGIN}\n`)).toBe(true);
    const removed = sidecar.removeSidecarConf(out, '2');
    expect(removed.startsWith(`# x\n${BEGIN}\n# y\n`)).toBe(true);
    expect(removed.endsWith(`${BEGIN}\n`)).toBe(true);
    expect(removed).not.toContain('; 2w\n');
  });

  test('sidecarConfPath: the environment variable, else the Issabel path', () => {
    expect(sidecar.sidecarConfPath()).toBe(confPath);
    const saved = process.env.OPDESK_PJSIP_CUSTOM_CONF;
    try {
      process.env.OPDESK_PJSIP_CUSTOM_CONF = '  ';
      expect(sidecar.sidecarConfPath()).toBe('/etc/asterisk/pjsip_custom.conf');
    } finally {
      process.env.OPDESK_PJSIP_CUSTOM_CONF = saved;
    }
  });

  test('names: the endpoint and AOR are {ext}w, the auth auth{ext}w', () => {
    expect(sidecar.sidecarName('2')).toBe('2w');
    expect(sidecar.sidecarAuthName('2')).toBe('auth2w');
    expect(sidecar.DEFAULT_CONTEXT).toBe('from-internal');
  });

  test('readSidecarConf and listSidecars: a missing file is no block and no groups', async () => {
    expect(await sidecar.readSidecarConf()).toEqual({ hasBlock: false, before: '', groups: [], after: '' });
    expect(await sidecar.listSidecars()).toEqual([]);
    fs.writeFileSync(confPath, withBlock([sidecar.renderSidecarGroup(BOB)]));
    expect(await sidecar.listSidecars()).toEqual([BOB]);
  });
});

describe('sidecar secret', () => {
  test('24 characters of A-Za-z0-9, and two calls differ', () => {
    for (let i = 0; i < 50; i++) expect(sidecar.generateSidecarSecret()).toMatch(/^[A-Za-z0-9]{24}$/);
    expect(sidecar.generateSidecarSecret()).not.toBe(sidecar.generateSidecarSecret());
    expect(sidecar.generateSidecarSecret(40)).toMatch(/^[A-Za-z0-9]{40}$/);
    expect(sidecar.SIDECAR_SECRET_LENGTH).toBe(24);
  });
});

describe('astdb device list', () => {
  test('deviceListWithSidecar appends the sidecar and never drops a device', () => {
    expect(sidecar.deviceListWithSidecar('2', '2')).toBe('2&2w');
    expect(sidecar.deviceListWithSidecar('2&2w', '2')).toBe('2&2w');
    expect(sidecar.deviceListWithSidecar(null, '2')).toBe('2&2w');
    expect(sidecar.deviceListWithSidecar('', '2')).toBe('2&2w');
    expect(sidecar.deviceListWithSidecar(' 2 & 5 ', '2')).toBe('2&5&2w');
    expect(sidecar.deviceListWithSidecar('22w&2', '2')).toBe('22w&2&2w'); // 22w is another extension's sidecar
  });

  test('deviceListWithoutSidecar removes exactly the sidecar, and an empty result is the extension', () => {
    expect(sidecar.deviceListWithoutSidecar('2&2w', '2')).toBe('2');
    expect(sidecar.deviceListWithoutSidecar('2w', '2')).toBe('2');
    expect(sidecar.deviceListWithoutSidecar('2&2w&5', '2')).toBe('2&5');
    expect(sidecar.deviceListWithoutSidecar(null, '2')).toBe('2');
    expect(sidecar.deviceListWithoutSidecar('22w&2', '2')).toBe('22w&2');
  });
});

describe('provisionSidecar', () => {
  test('on an empty temporary file: write, reload, then the astdb recipe, in this order', async () => {
    fs.writeFileSync(confPath, '');
    const out = await sidecar.provisionSidecar('2', OPTS);
    expect(out).toEqual({ ok: true, written: true, secret: SECRET_24 });
    expect(writes()).toEqual([
      ['Command', { Command: 'pjsip reload' }, 15], // the reload waits up to 15 seconds
      ['DBGet', { Family: 'AMPUSER', Key: '2/device' }],
      ['DBPut', { Family: 'AMPUSER', Key: '2/device', Val: '2&2w' }],
      ['DBGet', { Family: 'DEVICE', Key: '2w/dial' }],
      ['DBPut', { Family: 'DEVICE', Key: '2w/dial', Val: 'PJSIP/2w' }],
      ['DBGet', { Family: 'DEVICE', Key: '2w/user' }],
      ['DBPut', { Family: 'DEVICE', Key: '2w/user', Val: '2' }],
      ['DBGet', { Family: 'DEVICE', Key: '2w/type' }],
      ['DBPut', { Family: 'DEVICE', Key: '2w/type', Val: 'fixed' }],
      ['DBGet', { Family: 'DEVICE', Key: '2w/default_user' }],
      ['DBPut', { Family: 'DEVICE', Key: '2w/default_user', Val: '2' }],
    ]);
    expect([...astdb]).toEqual([
      ['AMPUSER/2/device', '2&2w'],
      ['DEVICE/2w/dial', 'PJSIP/2w'],
      ['DEVICE/2w/user', '2'],
      ['DEVICE/2w/type', 'fixed'],
      ['DEVICE/2w/default_user', '2'],
    ]);
    const text = fileText();
    const secret = (out as { secret: string }).secret;
    expect(passwordLine(text)).toBe(secret);
    await expect(sidecar.listSidecars()).resolves.toEqual([{ ...ANN, secret }]);
    expect(text.startsWith(`${BEGIN}\n; 2w\n[2w]\n`)).toBe(true);
    expect(text.endsWith(`${END}\n`)).toBe(true);
    // The main endpoint's rows were never written, and no full Apply Config ran.
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  test('a second call writes nothing and reloads nothing, but still reads the astdb keys', async () => {
    fs.writeFileSync(confPath, '');
    const first = await sidecar.provisionSidecar('2', OPTS);
    const text = fileText();
    mocked(amiAction).mockClear();
    const second = await sidecar.provisionSidecar('2', OPTS);
    expect(second).toEqual({ ok: true, written: false, secret: (first as { secret: string }).secret });
    expect(writes().map((c) => c[0])).toEqual(['DBGet', 'DBGet', 'DBGet', 'DBGet', 'DBGet']);
    expect(fileText()).toBe(text);
    expect(fs.readdirSync(tmpDir)).toEqual(['pjsip_custom.conf']);
  });

  test('Issabel rewrote the device list: one DBPut repairs it', async () => {
    await sidecar.provisionSidecar('2', OPTS);
    astdb.set('AMPUSER/2/device', '2');
    mocked(amiAction).mockClear();
    expect(await sidecar.assertSidecarAstdb('2')).toEqual({ ok: true, repaired: 1 });
    expect(writes()).toEqual([
      ['DBGet', { Family: 'AMPUSER', Key: '2/device' }],
      ['DBPut', { Family: 'AMPUSER', Key: '2/device', Val: '2&2w' }],
      ['DBGet', { Family: 'DEVICE', Key: '2w/dial' }],
      ['DBGet', { Family: 'DEVICE', Key: '2w/user' }],
      ['DBGet', { Family: 'DEVICE', Key: '2w/type' }],
      ['DBGet', { Family: 'DEVICE', Key: '2w/default_user' }],
    ]);
    expect(await sidecar.assertSidecarAstdb('2')).toEqual({ ok: true, repaired: 0 });
    // Other devices on the list stay.
    astdb.set('AMPUSER/2/device', '2&5');
    expect(await sidecar.assertSidecarAstdb('2')).toEqual({ ok: true, repaired: 1 });
    expect(astdb.get('AMPUSER/2/device')).toBe('2&5&2w');
  });

  test('an existing group keeps its secret and its caller id name when the display name is empty', async () => {
    const first = await sidecar.provisionSidecar('2', OPTS);
    const secret = (first as { secret: string }).secret;
    const second = await sidecar.provisionSidecar('2', { displayName: '', context: 'support', mailboxes: null });
    expect(second).toEqual({ ok: true, written: true, secret });
    const text = fileText();
    expect(passwordLine(text)).toBe(secret);
    expect(text).toContain('callerid=Ann <2>\n');
    expect(text).toContain('context=support\n');
    expect(text).toContain('mailboxes=2@device\n'); // the default
  });

  test('context and mailboxes come from the options, else from the defaults', async () => {
    await sidecar.provisionSidecar('2', { displayName: 'Ann', context: 'support', mailboxes: '7@device' });
    expect(fileText().split('\n')).toEqual(expect.arrayContaining(['context=support', 'mailboxes=7@device']));
    fs.rmSync(confPath, { force: true });
    await sidecar.provisionSidecar('2', { displayName: 'Ann', context: null, mailboxes: '' });
    expect(fileText().split('\n')).toEqual(expect.arrayContaining(['context=from-internal', 'mailboxes=2@device']));
  });

  test('a failed reload answers the reload stage, and nothing was asserted in the astdb', async () => {
    fs.writeFileSync(confPath, '');
    mocked(amiAction).mockImplementation(refusing('Command'));
    expect(await sidecar.provisionSidecar('2', OPTS)).toEqual({ ok: false, stage: 'reload', error: 'Permission denied' });
    expect(astdb.size).toBe(0);
    // The group was written: a later call finds it and keeps its secret.
    const again = await sidecar.provisionSidecar('2', OPTS);
    expect(again).toMatchObject({ ok: true, written: false });
    expect(passwordLine(fileText())).toBe((again as { secret: string }).secret);
  });

  test('AMI answering nothing is a failure, never a success', async () => {
    fs.writeFileSync(confPath, '');
    mocked(amiAction).mockImplementation(refusing('Command', null));
    expect(await sidecar.provisionSidecar('2', OPTS)).toEqual({ ok: false, stage: 'reload', error: 'AMI did not answer' });
    mocked(amiAction).mockImplementation(refusing('DBPut', null));
    fs.rmSync(confPath, { force: true });
    expect(await sidecar.provisionSidecar('2', OPTS)).toEqual({ ok: false, stage: 'astdb', error: 'AMI did not answer' });
    expect(await sidecar.pjsipReload()).toEqual({ ok: true, error: null });
  });

  test('a failed astdb write answers the astdb stage after the group was written and reloaded', async () => {
    fs.writeFileSync(confPath, '');
    const normal = mocked(amiAction).getMockImplementation();
    mocked(amiAction).mockImplementation(async (name: string, params: Record<string, string>) => {
      if (name === 'DBPut' && params.Family === 'DEVICE' && params.Key === '2w/type') return REFUSED;
      return (normal as (n: string, p: Record<string, string>) => AmiResult)(name, params);
    });
    expect(await sidecar.provisionSidecar('2', OPTS)).toEqual({ ok: false, stage: 'astdb', error: 'Permission denied' });
    expect(fileText()).toContain('; 2w\n');
    expect(astdb.has('AMPUSER/2/device')).toBe(true);
  });

  test('two sidecars provisioned at once both land in the block: the Desk writes its block one operation at a time', async () => {
    fs.writeFileSync(confPath, FOREIGN_BEFORE);
    const [first, second] = await Promise.all([
      sidecar.provisionSidecar('2', OPTS),
      sidecar.provisionSidecar('6002', { displayName: 'Bob', context: 'from-internal', mailboxes: '6002@device' }),
    ]);
    expect(first).toMatchObject({ ok: true, written: true });
    expect(second).toMatchObject({ ok: true, written: true });
    const parsed = await sidecar.readSidecarConf();
    expect(parsed.groups.map((g) => g.extension).sort()).toEqual(['2', '6002']);
    expect(parsed.before.startsWith(FOREIGN_BEFORE)).toBe(true);
    // Both are loaded, and each kept the secret it answered with.
    expect(passwordLine(fileText())).not.toBeNull();
    const text = fileText();
    expect(text).toContain(`password=${(first as { secret: string }).secret}\n`);
    expect(text).toContain(`password=${(second as { secret: string }).secret}\n`);
  });

  test('a removal racing a provisioning: the removed sidecar is gone and the other is there', async () => {
    await sidecar.provisionSidecar('2', OPTS);
    await sidecar.provisionSidecar('6002', { displayName: 'Bob', context: 'from-internal', mailboxes: '6002@device' });
    const [removed, kept] = await Promise.all([
      sidecar.removeSidecar('2'),
      sidecar.provisionSidecar('6002', { displayName: 'Bob', context: 'from-internal', mailboxes: '6002@device' }),
    ]);
    expect(removed).toEqual({ ok: true, written: true, secret: '' });
    expect(kept).toMatchObject({ ok: true });
    expect((await sidecar.listSidecars()).map((g) => g.extension)).toEqual(['6002']);
    expect(fileText()).toContain(BEGIN);
  });

  test('a failed write answers the write stage, leaves the previous content and no temporary file', async () => {
    await sidecar.provisionSidecar('2', OPTS);
    const before = fileText();
    mocked(amiAction).mockClear();
    jest.spyOn(fs.promises, 'rename').mockRejectedValue(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
    const out = await sidecar.provisionSidecar('2', { ...OPTS, displayName: 'Anna' });
    expect(out).toEqual({ ok: false, stage: 'write', error: `cannot write ${confPath}` });
    expect(fileText()).toBe(before);
    expect(fs.readdirSync(tmpDir)).toEqual(['pjsip_custom.conf']); // no temporary file left
    // Nothing ran after the failed write: no reload, no astdb action.
    expect(writes()).toEqual([]);
  });

  test('a failed write into a directory the Desk may not change is the FreePBX case: write, never success', async () => {
    jest.spyOn(fs.promises, 'open').mockRejectedValue(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
    expect(await sidecar.provisionSidecar('2', OPTS)).toEqual({ ok: false, stage: 'write', error: `cannot write ${confPath}` });
    expect(fs.existsSync(confPath)).toBe(false);
    expect(fs.readdirSync(tmpDir)).toEqual([]);
    expect(writes()).toEqual([]);
  });

  test('a file that exists but cannot be read is never replaced', async () => {
    fs.mkdirSync(confPath); // reading a directory fails, on every platform
    expect(await sidecar.provisionSidecar('2', OPTS)).toEqual({ ok: false, stage: 'write', error: `cannot read ${confPath}` });
    expect(await sidecar.removeSidecar('2')).toMatchObject({ ok: false, stage: 'write', error: `cannot read ${confPath}` });
    expect(fs.statSync(confPath).isDirectory()).toBe(true);
    expect(fs.readdirSync(tmpDir)).toEqual(['pjsip_custom.conf']);
    expect(writes()).toEqual([]);
  });

  test('an extension that is not purely numeric is refused before any read', async () => {
    for (const ext of ['', '2w', 'abc', '1;2', '-5', '2\n3', 'auth2w']) {
      expect(await sidecar.provisionSidecar(ext, OPTS)).toEqual({ ok: false, stage: 'write', error: 'extension must be numeric' });
      expect(await sidecar.removeSidecar(ext)).toEqual({ ok: false, stage: 'write', error: 'extension must be numeric' });
    }
    expect(writes()).toEqual([]);
    expect(fs.existsSync(confPath)).toBe(false);
    // Around the digits, whitespace is not part of the number.
    await sidecar.provisionSidecar(' 2 ', OPTS);
    expect(fileText()).toContain('; 2w\n[2w]\n');
  });

  test('the real write keeps the foreign content byte for byte and leaves no temporary file', async () => {
    fs.writeFileSync(confPath, FOREIGN_BEFORE);
    await sidecar.provisionSidecar('2', OPTS);
    const parsed = await sidecar.readSidecarConf();
    // The block is appended after one blank line; that separator is part of what precedes it.
    expect(parsed.before).toBe(`${FOREIGN_BEFORE}\n`);
    expect(parsed.groups[0]).toMatchObject({ extension: '2', calleridName: 'Ann', context: 'from-internal', mailboxes: '2@device' });
    expect(fileText().startsWith(FOREIGN_BEFORE)).toBe(true);
    expect(fs.readdirSync(tmpDir)).toEqual(['pjsip_custom.conf']);
    expect(await sidecar.listSidecars()).toHaveLength(1);
  });

  test('writeSidecarConf answers false and changes nothing when the rename fails', async () => {
    fs.writeFileSync(confPath, 'keep me\n');
    const spy = jest.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('EBUSY'));
    expect(await sidecar.writeSidecarConf('other\n')).toBe(false);
    expect(fileText()).toBe('keep me\n');
    expect(fs.readdirSync(tmpDir)).toEqual(['pjsip_custom.conf']);
    spy.mockRestore();
    expect(await sidecar.writeSidecarConf('other\n')).toBe(true);
    expect(fileText()).toBe('other\n');
  });

  test('the atomic replace keeps the mode of the file (POSIX only)', async () => {
    if (process.platform === 'win32') return; // Windows keeps no POSIX mode bits
    fs.writeFileSync(confPath, `${FOREIGN_BEFORE}\n`);
    fs.chmodSync(confPath, 0o600);
    await sidecar.provisionSidecar('2', OPTS);
    expect(fs.statSync(confPath).mode & 0o777).toBe(0o600);
    fs.rmSync(confPath, { force: true });
    await sidecar.provisionSidecar('2', OPTS);
    expect(fs.statSync(confPath).mode & 0o777).toBe(0o640); // a new file: 0640
  });
});

describe('removeSidecar', () => {
  test('after provisioning: the group goes, PJSIP reloads, the device keys go, the device list is restored', async () => {
    await sidecar.provisionSidecar('2', OPTS);
    astdb.set('AMPUSER/2/device', '2&2w&5');
    mocked(amiAction).mockClear();
    expect(await sidecar.removeSidecar('2')).toEqual({ ok: true, written: true, secret: '' });
    expect(writes()).toEqual([
      ['Command', { Command: 'pjsip reload' }, 15], // the reload waits up to 15 seconds
      ['DBDelTree', { Family: 'DEVICE', Key: '2w' }],
      ['DBGet', { Family: 'AMPUSER', Key: '2/device' }],
      ['DBPut', { Family: 'AMPUSER', Key: '2/device', Val: '2&5' }],
    ]);
    expect([...astdb]).toEqual([['AMPUSER/2/device', '2&5']]);
    expect(fileText()).not.toContain('MytellDesk browser sidecar');
    expect(await sidecar.listSidecars()).toEqual([]);
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
  });

  test('with the group of 6002 still present the block stays', async () => {
    await sidecar.provisionSidecar('2', OPTS);
    await sidecar.provisionSidecar('6002', { displayName: 'Bob', context: 'from-internal', mailboxes: '6002@device' });
    expect(await sidecar.removeSidecar('2')).toEqual({ ok: true, written: true, secret: '' });
    const text = fileText();
    expect(text).toContain(BEGIN);
    expect(text).toContain(END);
    expect(text).not.toContain('; 2w\n');
    expect((await sidecar.listSidecars()).map((g) => g.extension)).toEqual(['6002']);
    // The astdb of the other sidecar is untouched.
    expect(astdb.get('DEVICE/6002w/dial')).toBe('PJSIP/6002w');
    expect(astdb.get('AMPUSER/6002/device')).toBe('6002&6002w');
  });

  test('idempotent: a sidecar that is already gone from the file still has its astdb keys released', async () => {
    await sidecar.provisionSidecar('2', OPTS);
    const text = fileText();
    mocked(amiAction).mockClear();
    expect(await sidecar.removeSidecar('2')).toEqual({ ok: true, written: true, secret: '' });
    const cleared = fileText();
    mocked(amiAction).mockClear();
    expect(await sidecar.removeSidecar('2')).toEqual({ ok: true, written: false, secret: '' });
    expect(fileText()).toBe(cleared);
    expect(writes()).toEqual([
      ['DBDelTree', { Family: 'DEVICE', Key: '2w' }],
      ['DBGet', { Family: 'AMPUSER', Key: '2/device' }],
    ]);
    expect(text).toContain('; 2w\n');
  });

  test('an absent device list needs no restore', async () => {
    expect(await sidecar.releaseSidecarAstdb('2')).toBe(true);
    expect(writes()).toEqual([
      ['DBDelTree', { Family: 'DEVICE', Key: '2w' }],
      ['DBGet', { Family: 'AMPUSER', Key: '2/device' }],
    ]);
    astdb.set('AMPUSER/2/device', '2'); // Issabel already rewrote it
    expect(await sidecar.releaseSidecarAstdb('2')).toBe(true);
    expect(writes().filter((c) => c[0] === 'DBPut')).toEqual([]);
  });

  test('a refused DBDelTree answers the astdb stage with the reason, after the group was removed and reloaded', async () => {
    await sidecar.provisionSidecar('2', OPTS);
    mocked(amiAction).mockImplementation(refusing('DBDelTree'));
    expect(await sidecar.removeSidecar('2')).toEqual({ ok: false, stage: 'astdb', error: 'Permission denied' });
    expect(fileText()).not.toContain('MytellDesk browser sidecar');
    expect(astdb.get('AMPUSER/2/device')).toBe('2&2w'); // the device list is left alone
    expect(await sidecar.removeSidecar('2')).toMatchObject({ ok: false, stage: 'astdb' }); // a retry: the same honest answer
  });

  test('a refused restore of the device list answers the astdb stage', async () => {
    await sidecar.provisionSidecar('2', OPTS);
    mocked(amiAction).mockImplementation(refusing('DBPut'));
    expect(await sidecar.removeSidecar('2')).toMatchObject({ ok: false, stage: 'astdb' });
    expect(astdb.get('AMPUSER/2/device')).toBe('2&2w');
    expect([...astdb.keys()].some((k) => k.startsWith('DEVICE/2w'))).toBe(false);
  });
});

describe('sidecar tier selection', () => {
  const ensure = (over: Partial<readiness.EnsureInput> = {}) => readiness.ensureExtensionWebrtc({ extension: '2', pbx: 'Issabel', ...over });

  test('a desk phone registered: the companion endpoint is created and the main endpoint is never written', async () => {
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE]);
    const out = await ensure({ actor: { actorExt: '2', actorUserId: 7 } });
    expect(out).toEqual({
      webrtc_ready: true,
      provisioning: 'sidecar',
      notice: null,
      source: 'live',
      sidecar: { extension: '2w', secret: SECRET_24 },
    });
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('2', 'sidecar');
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledTimes(1);
    // The live check read the sidecar.
    expect(mocked(liveEndpointDetail).mock.calls.map((c) => c[0])).toEqual(['2', '2w']);
    expect(mocked(dbm.getExtensionDialContext)).toHaveBeenCalledWith('2');
    // The audit row of the attempt carries the outcome, never the secret.
    expect(dbm.insertAuditLog).toHaveBeenCalledTimes(1);
    const [action, entityType, opts] = mocked(dbm.insertAuditLog).mock.calls[0] as [string, string, Record<string, unknown>];
    expect([action, entityType]).toEqual(['update', 'extension']);
    expect(opts).toMatchObject({ actorExt: '2', actorUserId: 7, entityId: '2', summary: 'auto-provision WebRTC: sidecar' });
    expect(JSON.parse(opts.detail as string)).toEqual({
      trigger: 'webrtc-config',
      extension: '2',
      provisioning: 'sidecar',
      source: 'live',
      notice: null,
      error: null,
    });
    expect(String(opts.detail)).not.toContain(out.sidecar?.secret);
    const text = fileText();
    expect(text).toContain('callerid=Ann <2>\n');
    expect(passwordLine(text)).toBe(out.sidecar?.secret);
  });

  test('unknown devices still answer unknown, and no file is written', async () => {
    mocked(endpointContacts).mockResolvedValue(null);
    expect(await ensure()).toEqual({
      webrtc_ready: false,
      provisioning: 'unknown',
      notice: expect.objectContaining({ code: 'webrtc.unknown' }),
      source: 'live',
      sidecar: null,
    });
    expect(fs.existsSync(confPath)).toBe(false);
    expect(writes()).toEqual([]);
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
  });

  test('WebSocket-only contacts still convert the endpoint itself, with no sidecar file content', async () => {
    mocked(liveEndpointDetail).mockResolvedValueOnce({ ...MAIN_PLAIN }).mockResolvedValue({ ...MAIN_READY });
    mocked(endpointContacts).mockResolvedValue([WS_CONTACT]);
    expect(await ensure()).toEqual({ webrtc_ready: true, provisioning: 'provisioned', notice: null, source: 'live', sidecar: null });
    expect(dbm.writeExtensionWebrtc).toHaveBeenCalledWith('2', true, 'Issabel', { fixCodecs: false });
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('2', 'yes');
    expect(reloadAsteriskSipDetail).toHaveBeenCalledWith('Issabel');
    expect(fs.existsSync(confPath)).toBe(false);
    expect(writes()).toEqual([]);
  });

  test('a sidecar reload failure is a failure: failed, remembered, the flag untouched', async () => {
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE]);
    mocked(amiAction).mockImplementation(refusing('Command'));
    const out = await ensure();
    expect(out).toMatchObject({
      webrtc_ready: false,
      provisioning: 'failed',
      notice: { code: 'webrtc.provisionFailed', detail: 'Permission denied' },
      sidecar: null,
    });
    expect(out.notice?.message).toBe('The browser sidecar was written, but Asterisk did not load it.');
    expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    // Remembered: the next request does not reload again at once.
    expect(await ensure()).toEqual(out);
    expect(writes().filter((c) => c[0] === 'Command')).toHaveLength(1);
  });

  test('a sidecar Asterisk has not loaded is a failure with its own message', async () => {
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE]);
    mocked(liveEndpointDetail).mockResolvedValue({ ...MAIN_PLAIN }); // 2w is never there
    const out = await ensure();
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'failed', sidecar: null });
    expect(out.notice?.code).toBe('webrtc.provisionFailed');
    expect(out.notice?.message).toBe('The browser sidecar was saved, but Asterisk has not loaded it yet.');
    // Something was written, so the write's reload already ran: no second one.
    expect(writes().filter((c) => c[0] === 'Command')).toHaveLength(1);
    expect(dbm.setUsersWebrtcFlag).toHaveBeenCalledWith('2', 'sidecar');
  });

  test('a sidecar that is not live although nothing was written gets exactly one reload', async () => {
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE]);
    expect(await ensure()).toMatchObject({ provisioning: 'sidecar' });
    // Asterisk lost the endpoint (a reload the Desk never saw); the file still has it.
    readiness.resetProvisioningState();
    mocked(liveEndpointDetail).mockResolvedValue({ ...MAIN_PLAIN });
    const out = await ensure();
    expect(out).toMatchObject({ webrtc_ready: false, provisioning: 'failed' });
    expect(writes().map((c) => c[0])).toEqual([
      'Command', // the write
      'DBGet', 'DBPut', 'DBGet', 'DBPut', 'DBGet', 'DBPut', 'DBGet', 'DBPut', 'DBGet', 'DBPut',
      'DBGet', 'DBGet', 'DBGet', 'DBGet', 'DBGet', // the second call: a steady astdb
      'Command', // the one reload
    ]);
    // Loaded at once after that reload, it is the sidecar answer.
    readiness.resetProvisioningState();
    mocked(liveEndpointDetail).mockResolvedValueOnce({ ...MAIN_PLAIN }).mockResolvedValueOnce({ ...MAIN_PLAIN }).mockResolvedValue({ ...SIDECAR_LIVE });
    expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'sidecar' });
  });

  test('shadow mode never reaches the sidecar tier: blocked, nothing written', async () => {
    process.env.OPDESK_SHADOW = '1';
    try {
      mocked(endpointContacts).mockResolvedValue([DESK_PHONE]);
      expect(await ensure()).toMatchObject({ webrtc_ready: false, provisioning: 'blocked', notice: { code: 'webrtc.shadow' }, sidecar: null });
      expect(fs.existsSync(confPath)).toBe(false);
      expect(writes()).toEqual([]);
      expect(dbm.setUsersWebrtcFlag).not.toHaveBeenCalled();
    } finally {
      delete process.env.OPDESK_SHADOW;
    }
  });

  test('a desk phone that is switched off does not move the extension back', async () => {
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE]);
    const first = await ensure();
    expect(first).toMatchObject({ provisioning: 'sidecar' });
    const text = fileText();
    // Later: no contact at all, which alone would be tier 1.
    readiness.resetProvisioningState();
    mocked(endpointContacts).mockResolvedValue([]);
    mocked(amiAction).mockClear();
    expect(await ensure()).toEqual(first);
    expect(dbm.writeExtensionWebrtc).not.toHaveBeenCalled();
    expect(reloadAsteriskSipDetail).not.toHaveBeenCalled();
    expect(fileText()).toBe(text);
    // Only the astdb keys were read; nothing was reloaded.
    expect(writes().map((c) => c[0])).toEqual(['DBGet', 'DBGet', 'DBGet', 'DBGet', 'DBGet']);
  });

  test('Issabel rewrote the device list: the next config request repairs it with one write', async () => {
    mocked(endpointContacts).mockResolvedValue([DESK_PHONE]);
    expect(await ensure()).toMatchObject({ provisioning: 'sidecar' });
    astdb.set('AMPUSER/2/device', '2'); // saved in Issabel's panel: the sidecar is gone from the list
    readiness.resetProvisioningState();
    mocked(amiAction).mockClear();
    expect(await ensure()).toMatchObject({ webrtc_ready: true, provisioning: 'sidecar' });
    expect(writes().filter((c) => c[0] === 'DBPut')).toEqual([['DBPut', { Family: 'AMPUSER', Key: '2/device', Val: '2&2w' }]]);
    expect(astdb.get('AMPUSER/2/device')).toBe('2&2w');
    expect(writes().some((c) => c[0] === 'Command')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The codec list of a sidecar that exists already, while Asterisk's codecs are unknown
// ---------------------------------------------------------------------------

describe('the codecs of an existing sidecar', () => {
  // Last in the file: it tells the module a codec list, which the tests before it do not expect.
  const NARROW = 'ulaw,alaw,g722,opus';
  const WIDE = 'opus,g722,ulaw,alaw';

  test('while the codecs cannot be read an existing sidecar keeps its list: nothing written, nothing reloaded', async () => {
    sidecar.setSidecarCodecs(['opus', 'g722', 'ulaw', 'alaw']);
    await sidecar.provisionSidecar('2', OPTS);
    const written = fileText();
    expect(written).toContain(`allow=${WIDE}\n`);
    // The Manager interface does not answer `core show codecs audio` (services/webrtc-readiness).
    sidecar.setSidecarCodecs(null);
    expect(sidecar.sidecarCodecList()).toBe(WIDE);
    mocked(amiAction).mockClear();
    const again = await sidecar.provisionSidecar('2', OPTS);
    expect(again).toMatchObject({ ok: true, written: false });
    expect(fileText()).toBe(written);
    expect(writes().map((c) => c[0])).toEqual(['DBGet', 'DBGet', 'DBGet', 'DBGet', 'DBGet']);
    // Written again for another reason (the caller id name): with the list it has, not the list of before.
    const renamed = await sidecar.provisionSidecar('2', { ...OPTS, displayName: 'Anna' });
    expect(renamed).toMatchObject({ ok: true, written: true });
    expect(fileText()).toContain('callerid=Anna <2>\n');
    expect(fileText()).toContain(`allow=${WIDE}\n`);
    expect(fileText()).not.toContain(`allow=${NARROW}\n`);
  });

  test('one with the list of before keeps that too while nothing is known, and gets the wideband-first list once something is', async () => {
    sidecar.setSidecarCodecs(['ulaw', 'alaw', 'g722', 'opus']);
    await sidecar.provisionSidecar('2', OPTS);
    const written = fileText();
    sidecar.setSidecarCodecs(null);
    mocked(amiAction).mockClear();
    expect(await sidecar.provisionSidecar('2', OPTS)).toMatchObject({ ok: true, written: false });
    expect(fileText()).toBe(written);
    expect(writes().map((c) => c[0])).toEqual(['DBGet', 'DBGet', 'DBGet', 'DBGet', 'DBGet']); // the astdb keys only
    // Asterisk's codecs are read: the list is not the one the Desk writes, so it is rewritten. Once.
    sidecar.setSidecarCodecs(['opus', 'g722', 'ulaw', 'alaw']);
    expect(await sidecar.provisionSidecar('2', OPTS)).toMatchObject({ ok: true, written: true });
    expect(fileText()).toContain(`allow=${WIDE}\n`);
    expect(fileText()).not.toContain(`allow=${NARROW}\n`);
    expect(writes().filter((c) => c[0] === 'Command')).toEqual([['Command', { Command: 'pjsip reload' }, 15]]);
    expect(await sidecar.provisionSidecar('2', OPTS)).toMatchObject({ ok: true, written: false });
  });

  test('a list that is not codec names changes nothing; an unknown one leaves the list of the others as it was', () => {
    sidecar.setSidecarCodecs(['opus', 'g722', 'ulaw', 'alaw']);
    sidecar.setSidecarCodecs([]);
    expect(sidecar.sidecarCodecList()).toBe(WIDE);
    sidecar.setSidecarCodecs(null);
    expect(sidecar.sidecarCodecList()).toBe(WIDE);
  });
});
