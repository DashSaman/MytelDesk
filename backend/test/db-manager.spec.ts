/**
 * Unit tests for the db-manager sections (pbx, users, groups, platform, ops) with the
 * MySQL pool mocked: each test routes SQL text to canned rows and asserts on the
 * statements issued. The behaviours covered are the ones where OpDesk deliberately
 * differs from a naive port: null-vs-[] on a PBX read failure, opt-in pruning, the
 * '\n' binding hash, opd_ keys, system pause reasons, UPDATE-only PBX names.
 */

jest.mock('../src/db/pool', () => {
  const actual = jest.requireActual('../src/db/pool');
  return {
    ...actual,
    query: jest.fn(),
    queryOne: jest.fn(),
    execute: jest.fn(),
    withConnection: jest.fn(),
    withTransaction: jest.fn(),
    keysetPage: jest.fn(),
  };
});

import * as pool from '../src/db/pool';
import { setLogLevel } from '../src/core/logger';
import * as pbx from '../src/db/manager/pbx';
import * as users from '../src/db/manager/users';
import * as groups from '../src/db/manager/groups';
import * as platform from '../src/db/manager/platform';
import * as ops from '../src/db/manager/ops';

const q = pool.query as jest.Mock;
const q1 = pool.queryOne as jest.Mock;
const ex = pool.execute as jest.Mock;
const withConn = pool.withConnection as jest.Mock;
const withTx = pool.withTransaction as jest.Mock;

const CONN = { beginTransaction: jest.fn(), commit: jest.fn(), rollback: jest.fn(async () => undefined) };

type Handler = (params: unknown[]) => unknown;

/** Route every statement by regex; an unmatched statement fails the test loudly. */
function route(handlers: [RegExp, Handler][]): void {
  const pick = (sql: string, params: unknown[]) => {
    for (const [re, fn] of handlers) if (re.test(sql)) return fn(params);
    throw new Error(`unexpected SQL: ${sql}`);
  };
  q.mockImplementation(async (sql: string, params: unknown[] = []) => pick(sql, params));
  q1.mockImplementation(async (sql: string, params: unknown[] = []) => pick(sql, params));
  ex.mockImplementation(async (sql: string, params: unknown[] = []) => pick(sql, params) ?? { affectedRows: 1, insertId: 1 });
}

function dbError(errno: number, message = 'db error'): Error {
  return Object.assign(new Error(message), { errno, sqlState: 'HY000', code: 'ER_X' });
}

const executed = () => ex.mock.calls.map((c) => String(c[0]));

beforeAll(() => setLogLevel('CRITICAL'));

beforeEach(() => {
  jest.resetAllMocks();
  withConn.mockImplementation(async (fn: (c: unknown) => unknown) => fn(CONN));
  withTx.mockImplementation(async (fn: (c: unknown) => unknown) => fn(CONN));
});

// ---------------------------------------------------------------------------
// pbx
// ---------------------------------------------------------------------------

describe('getExtensionsFromDb', () => {
  it('returns null when both the users and ps_endpoints reads fail', async () => {
    route([[/FROM users|FROM ps_endpoints/, () => { throw dbError(1146); }]]);
    expect(await pbx.getExtensionsFromDb()).toBeNull();
  });

  it('returns [] (a read that worked) when users is empty and ps_endpoints is missing', async () => {
    route([
      [/FROM users/, () => []],
      [/FROM ps_endpoints/, () => { throw dbError(1146); }],
    ]);
    expect(await pbx.getExtensionsFromDb()).toEqual([]);
  });

  it('returns null when the connection itself fails', async () => {
    withConn.mockRejectedValue(dbError(2003, 'connect ECONNREFUSED'));
    expect(await pbx.getExtensionsFromDb()).toBeNull();
  });

  it('falls back to numeric ps_endpoints ids when users has none', async () => {
    route([
      [/FROM users/, () => { throw dbError(1146); }],
      [/FROM ps_endpoints/, () => [{ id: '1001' }, { id: 1002 }]],
    ]);
    expect(await pbx.getExtensionsFromDb()).toEqual(['1001', '1002']);
  });
});

describe('getExtensionNamesFromDb', () => {
  it('tops users.name up from ps_endpoints per extension', async () => {
    route([
      [/FROM users/, () => [{ extension: '1001', name: 'Alice' }, { extension: '1002', name: '' }]],
      [/FROM ps_endpoints/, () => [{ id: '1001', description: 'Other' }, { id: '1002', description: 'Bob' }]],
    ]);
    expect(await pbx.getExtensionNamesFromDb()).toEqual({ '1001': 'Alice', '1002': 'Bob' });
  });
});

describe('setExtensionNameInPbx', () => {
  it('only ever UPDATEs asterisk.users (never inserts a bare row)', async () => {
    route([[/^UPDATE users SET name/, () => ({ affectedRows: 0 })]]);
    expect(await pbx.setExtensionNameInPbx('1001', 'Alice')).toBe(true);
    expect(executed()).toEqual(['UPDATE users SET name = ? WHERE extension = ?']);
    expect(ex.mock.calls[0][2]).toBe('pbx');
  });
});

describe('writeExtensionWebrtc', () => {
  type SipRow = { id: string; keyword: string; data: string; flags: number };
  const PEM = pbx.ISSABEL_DTLS_CERTIFICATE;
  const INSERT_DENIED = "INSERT command denied to user 'opdesk'@'localhost' for table 'asterisk'.'sip'";
  const UPDATE_DENIED = "UPDATE command denied to user 'opdesk'@'localhost' for table 'asterisk'.'sip'";
  const key = (id: unknown, keyword: unknown) => JSON.stringify([String(id), String(keyword)]);

  /**
   * An in-memory asterisk.sip behind the pool mock: the existence read, the INSERT (flags 0,
   * or refused), the UPDATE (rows changed, or refused) and the read-back. `silent` makes an
   * UPDATE be answered as done without changing the row, the way a lost write or a trigger
   * would look; `certman` is FreePBX's certificate mapping table.
   */
  function sipTable(seed: SipRow[] = []) {
    const table = {
      rows: new Map<string, SipRow>(seed.map((row) => [key(row.id, row.keyword), { ...row }])),
      denied: { insert: false, update: false },
      silent: new Set<string>(),
      certman: { missing: false, replaces: 0, deletes: 0 },
      row: (keyword: string): SipRow | undefined => table.rows.get(key('1001', keyword)),
    };
    route([
      [/SELECT 1 AS found FROM sip/, (p) => (table.rows.has(key(p[0], p[1])) ? { found: 1 } : null)],
      [/^INSERT INTO sip/, (p) => {
        if (table.denied.insert) throw dbError(1142, INSERT_DENIED);
        table.rows.set(key(p[0], p[1]), { id: String(p[0]), keyword: String(p[1]), data: String(p[2]), flags: 0 });
        return { affectedRows: 1, insertId: 0 };
      }],
      [/^UPDATE sip SET data/, (p) => {
        if (table.denied.update) throw dbError(1142, UPDATE_DENIED);
        const row = table.rows.get(key(p[1], p[2]));
        if (!row || row.data === String(p[0])) return { affectedRows: 0 };
        if (!table.silent.has(row.keyword)) row.data = String(p[0]);
        return { affectedRows: 1 };
      }],
      [/^SELECT keyword, data FROM sip/, (p) => {
        const keywords = new Set(p.slice(1).map(String));
        return [...table.rows.values()]
          .filter((row) => row.id === String(p[0]) && keywords.has(row.keyword))
          .map((row) => ({ keyword: row.keyword, data: row.data }));
      }],
      [/^REPLACE INTO certman_mapping/, () => {
        if (table.certman.missing) throw dbError(1146);
        table.certman.replaces += 1;
        return { affectedRows: 1 };
      }],
      [/^DELETE FROM certman_mapping/, () => {
        if (table.certman.missing) throw dbError(1146);
        table.certman.deletes += 1;
        return { affectedRows: 0 };
      }],
    ]);
    return table;
  }
  const data = (table: ReturnType<typeof sipTable>, keyword: string): string | undefined => table.row(keyword)?.data;
  /** What a stock Issabel extension looks like before the Desk touches it. */
  const PLAIN_SEED: SipRow[] = [
    { id: '1001', keyword: 'secret', data: 'x', flags: 11 },
    { id: '1001', keyword: 'media_encryption', data: 'no', flags: 11 },
    { id: '1001', keyword: 'transport', data: 'transport-udp', flags: 11 },
  ];
  /** FreePBX always has the four rows; a stock extension has them off. */
  const FREEPBX_SEED = (value: string, enc: string): SipRow[] => [
    { id: '1001', keyword: 'rtcp_mux', data: value, flags: 11 },
    { id: '1001', keyword: 'avpf', data: value, flags: 11 },
    { id: '1001', keyword: 'icesupport', data: value, flags: 11 },
    { id: '1001', keyword: 'media_encryption', data: enc, flags: 11 },
  ];
  /** The real withTransaction rolls back when the callback throws: observe that the throw reaches it. */
  function observeRollback(): () => boolean {
    let thrown = false;
    withTx.mockImplementation(async (fn: (c: unknown) => unknown) => {
      try {
        return await fn(CONN);
      } catch (e) {
        thrown = true;
        throw e;
      }
    });
    return () => thrown;
  }

  afterEach(() => pbx.setSipReloader(undefined as unknown as null));

  it('Issabel enable inserts the missing rows with the WebRTC profile and a blank transport, and writes allow only when asked', async () => {
    const reload = jest.fn();
    pbx.setSipReloader(reload);
    const table = sipTable(PLAIN_SEED);
    expect(await pbx.writeExtensionWebrtc('1001', true, 'Issabel', { certificate: true, fixCodecs: false })).toEqual({ ok: true });
    expect(data(table, 'media_encryption')).toBe('dtls');
    expect(data(table, 'ice_support')).toBe('yes');
    expect(data(table, 'use_avpf')).toBe('yes');
    expect(data(table, 'rtcp_mux')).toBe('yes');
    expect(data(table, 'dtls_verify')).toBe('fingerprint');
    expect(data(table, 'dtls_cert_file')).toBe(PEM);
    expect(data(table, 'dtls_private_key')).toBe(PEM);
    expect(data(table, 'dtls_auto_generate_cert')).toBe('no');
    expect(data(table, 'transport')).toBe('');
    // Untouched rows, and the flags of rows that already existed, stay as they were.
    expect(table.row('secret')).toEqual({ id: '1001', keyword: 'secret', data: 'x', flags: 11 });
    expect(table.row('media_encryption')?.flags).toBe(11);
    expect(table.row('transport')?.flags).toBe(11);
    expect(table.row('allow')).toBeUndefined();
    const inserted = [...table.rows.values()].filter((row) => !PLAIN_SEED.some((seeded) => seeded.keyword === row.keyword));
    expect(inserted).toHaveLength(7);
    expect(inserted.every((row) => row.flags === 0)).toBe(true);
    // One transaction on the PBX pool, the one INSERT shape, and no reload from inside the write.
    expect(withTx).toHaveBeenCalledTimes(1);
    expect(withTx.mock.calls[0][1]).toBe('pbx');
    expect(new Set(executed().filter((s) => /^INSERT INTO sip/.test(s)))).toEqual(
      new Set(['INSERT INTO sip (id, keyword, data, flags) VALUES (?, ?, ?, 0)']),
    );
    expect(reload).not.toHaveBeenCalled();
  });

  it('without the certificate the write uses the auto-generated one', async () => {
    const table = sipTable(PLAIN_SEED);
    expect(await pbx.writeExtensionWebrtc('1001', true, 'Issabel', { certificate: false, fixCodecs: false })).toEqual({ ok: true });
    expect(data(table, 'dtls_auto_generate_cert')).toBe('yes');
    expect(table.row('dtls_cert_file')).toBeUndefined();
    expect(table.row('dtls_private_key')).toBeUndefined();
    expect(table.row('allow')).toBeUndefined();
  });

  it('with fixCodecs it also writes the browser codec list', async () => {
    const table = sipTable(PLAIN_SEED);
    expect(await pbx.writeExtensionWebrtc('1001', true, 'Issabel', { certificate: true, fixCodecs: true })).toEqual({ ok: true });
    expect(data(table, 'allow')).toBe('ulaw,alaw,g722,opus');
    expect(data(table, 'dtls_cert_file')).toBe(PEM);
  });

  it("disable returns the endpoint to the stock plain profile, the panel's webrtc option included, and never reloads by itself", async () => {
    const reload = jest.fn();
    pbx.setSipReloader(reload);
    // The extension as the Issabel panel leaves it with its own WebRTC option switched on.
    const table = sipTable([
      ...PLAIN_SEED,
      { id: '1001', keyword: 'webrtc', data: 'yes', flags: 3 },
      { id: '1001', keyword: 'rtcp_mux', data: 'yes', flags: 3 },
    ]);
    expect(await pbx.writeExtensionWebrtc('1001', false, 'Issabel', { certificate: true })).toEqual({ ok: true });
    // The panel's option keeps an endpoint on DTLS even with every media row off, so it goes off first.
    expect(pbx.ISSABEL_WEBRTC_OFF[0]).toEqual(['webrtc', 'no']);
    expect(data(table, 'webrtc')).toBe('no');
    expect(table.row('webrtc')?.flags).toBe(3);
    expect(data(table, 'media_encryption')).toBe('no');
    expect(data(table, 'ice_support')).toBe('no');
    expect(data(table, 'use_avpf')).toBe('no');
    expect(data(table, 'rtcp_mux')).toBe('no');
    expect(table.row('rtcp_mux')?.flags).toBe(3);
    expect(data(table, 'dtls_verify')).toBe('no');
    expect(data(table, 'dtls_cert_file')).toBe('');
    expect(data(table, 'dtls_private_key')).toBe('');
    expect(data(table, 'transport')).toBe('transport-udp');
    expect(reload).not.toHaveBeenCalled();
  });

  it("disable switches the panel's webrtc option off for a stock extension too: the row is inserted", async () => {
    const table = sipTable(PLAIN_SEED);
    expect(await pbx.writeExtensionWebrtc('1001', false, 'Issabel')).toEqual({ ok: true });
    expect(table.row('webrtc')).toEqual({ id: '1001', keyword: 'webrtc', data: 'no', flags: 0 });
  });

  it.each([
    ['INSERT', 'insert'],
    ['UPDATE', 'update'],
  ] as const)('a denied %s fails the whole write with the driver message, reaching the rollback, and nothing reloads', async (_statement, arm) => {
    const reload = jest.fn();
    pbx.setSipReloader(reload);
    const rolledBack = observeRollback();
    const table = sipTable(PLAIN_SEED);
    table.denied[arm] = true;
    expect(await pbx.writeExtensionWebrtc('1001', true, 'Issabel', { certificate: true, fixCodecs: false })).toEqual({
      ok: false,
      error: expect.stringContaining('command denied'),
    });
    expect(rolledBack()).toBe(true);
    expect(reload).not.toHaveBeenCalled();
  });

  it('a row that does not read back as written fails the write instead of reporting success', async () => {
    const rolledBack = observeRollback();
    const table = sipTable([...PLAIN_SEED, { id: '1001', keyword: 'rtcp_mux', data: 'no', flags: 5 }]);
    table.silent.add('rtcp_mux');
    expect(await pbx.writeExtensionWebrtc('1001', true, 'Issabel', { certificate: false, fixCodecs: false })).toEqual({
      ok: false,
      error: expect.stringContaining('rtcp_mux'),
    });
    expect(rolledBack()).toBe(true);
    expect(withTx).toHaveBeenCalledTimes(1);
  });

  it('FreePBX enable updates its four keywords and binds the certificate mapping once', async () => {
    const table = sipTable(FREEPBX_SEED('no', 'no'));
    expect(await pbx.writeExtensionWebrtc('1001', true, 'FreePBX', { certificate: true })).toEqual({ ok: true });
    expect(data(table, 'rtcp_mux')).toBe('yes');
    expect(data(table, 'avpf')).toBe('yes');
    expect(data(table, 'icesupport')).toBe('yes');
    expect(data(table, 'media_encryption')).toBe('dtls');
    // The FreePBX keyword set is not extended: nothing is inserted, every row keeps its flags.
    expect(executed().some((s) => /^INSERT INTO sip/.test(s))).toBe(false);
    expect(table.row('allow')).toBeUndefined();
    expect([...table.rows.values()].every((row) => row.flags === 11)).toBe(true);
    expect(table.certman.replaces).toBe(1);
    expect(executed().filter((s) => /certman/.test(s))).toEqual([
      "REPLACE INTO certman_mapping (id, cid, verify, setup, rekey, auto_generate_cert) VALUES (?, 2, 'fingerprint', 'actpass', 0, 0)",
    ]);
  });

  it('FreePBX without the keyword rows is a failure, not a success', async () => {
    const rolledBack = observeRollback();
    sipTable([]);
    expect(await pbx.writeExtensionWebrtc('1001', true, 'FreePBX')).toEqual({ ok: false, error: expect.stringContaining('rtcp_mux') });
    expect(rolledBack()).toBe(true);
  });

  it('FreePBX without a certman_mapping table still applies the keywords', async () => {
    const table = sipTable(FREEPBX_SEED('no', 'no'));
    table.certman.missing = true;
    expect(await pbx.writeExtensionWebrtc('1001', true, 'FreePBX')).toEqual({ ok: true });
    expect(data(table, 'rtcp_mux')).toBe('yes');
    expect(data(table, 'media_encryption')).toBe('dtls');
  });

  it('FreePBX disable turns the four keywords off and removes the certificate mapping', async () => {
    const table = sipTable(FREEPBX_SEED('yes', 'dtls'));
    expect(await pbx.writeExtensionWebrtc('1001', false, 'FreePBX')).toEqual({ ok: true });
    expect(data(table, 'rtcp_mux')).toBe('no');
    expect(data(table, 'avpf')).toBe('no');
    expect(data(table, 'icesupport')).toBe('no');
    expect(data(table, 'media_encryption')).toBe('no');
    expect(table.certman.deletes).toBe(1);
    expect(executed()).toContain('DELETE FROM certman_mapping WHERE id = ?');
  });

  it('a blank extension is refused before any statement', async () => {
    for (const blank of ['', '   ', null, undefined]) {
      expect(await pbx.writeExtensionWebrtc(blank as string, true, 'Issabel')).toEqual({ ok: false, error: 'extension required' });
    }
    expect(ex).not.toHaveBeenCalled();
    expect(q).not.toHaveBeenCalled();
    expect(q1).not.toHaveBeenCalled();
    expect(withTx).not.toHaveBeenCalled();
  });
});

describe('cdrChannelExt', () => {
  it('strips the w of a browser sidecar channel and leaves every other name as it was', () => {
    const sql = pbx.cdrChannelExt('src');
    // One SQL expression, no subquery: the inner name is written out for each of its four uses
    // (CASE WHEN, LEFT, CHAR_LENGTH, ELSE) -- the plan's formula needs it four times, not three.
    expect(sql).toContain('LEFT(SUBSTRING_INDEX');
    expect(sql).toContain("REGEXP '^[0-9]+w$'");
    expect(sql.match(/src/g)).toHaveLength(4);
    expect(sql).not.toMatch(/\(\s*SELECT\b/i);
    // The exact text, with the inner name (the text after the last slash, in front of the first
    // hyphen) spelled out once: LEFT(v, CHAR_LENGTH(v) - 1) drops exactly the trailing `w`.
    const name = "SUBSTRING_INDEX(SUBSTRING_INDEX(SUBSTRING_INDEX(src, '@', 1), '-', 1), '/', -1)";
    expect(sql).toBe(`CASE WHEN ${name} REGEXP '^[0-9]+w$' THEN LEFT(${name}, CHAR_LENGTH(${name}) - 1) ELSE ${name} END`);
    expect(pbx.cdrChannelExt('c.dst').match(/c\.dst/g)).toHaveLength(4);
  });

  it('its logic on the channel forms Asterisk produces here (a model of the two string functions)', () => {
    // No database is available to this suite (the pools point at 127.0.0.1:1), so the SQL text
    // is pinned exactly above and its logic is followed here with a small model of
    // SUBSTRING_INDEX and of the pattern, which is all the fragment uses.
    const substringIndex = (s: string, delim: string, count: number): string => {
      const parts = s.split(delim);
      return count > 0 ? parts.slice(0, count).join(delim) : parts.slice(parts.length + count).join(delim);
    };
    const evaluate = (value: string): string => {
      const name = substringIndex(substringIndex(substringIndex(value, '@', 1), '-', 1), '/', -1);
      return /^[0-9]+w$/.test(name) ? name.slice(0, -1) : name;
    };
    expect(
      [
        ['PJSIP/1003-0000abcd', '1003'],
        ['PJSIP/2w-0000001e', '2'],
        ['PJSIP/21w-00000002', '21'],
        ['Local/1003@from-queue-0001;1', '1003'],
        ['PJSIP/trunk-0000abcd', 'trunk'],
        ['PJSIP/2week-00000004', '2week'], // w only as the last character of a numeric name
      ].map(([channel]) => evaluate(channel as string)),
    ).toEqual(['1003', '2', '21', '1003', 'trunk', '2week']);
  });
});

describe('desk users and the profile', () => {
  it('deskHasExtension asks the Desk users table: true for an existing row, false for a missing one or a failed read', async () => {
    route([[/SELECT 1 AS found FROM users/, () => ({ found: 1 })]]);
    expect(await pbx.deskHasExtension('1001')).toBe(true);
    expect(withConn).toHaveBeenCalledTimes(1);
    expect(withConn.mock.calls[0]).toHaveLength(1); // no database argument: the default app pool
    expect(q1.mock.calls[0][0]).toBe('SELECT 1 AS found FROM users WHERE extension = ? LIMIT 1');
    expect(q1.mock.calls[0][1]).toEqual(['1001']);
    route([[/SELECT 1 AS found FROM users/, () => null]]);
    expect(await pbx.deskHasExtension('1001')).toBe(false);
    withConn.mockRejectedValue(dbError(2003));
    expect(await pbx.deskHasExtension('1001')).toBe(false);
    withConn.mockClear();
    expect(await pbx.deskHasExtension('  ')).toBe(false);
    expect(withConn).not.toHaveBeenCalled();
  });

  it('setUsersWebrtcFlag is the only writer of users.webrtc, on the app pool', async () => {
    route([[/^UPDATE users SET webrtc/, () => ({ affectedRows: 0 })]]);
    expect(await pbx.setUsersWebrtcFlag('1001', 'yes')).toBe(true);
    expect(ex.mock.calls[0].slice(0, 2)).toEqual(['UPDATE users SET webrtc = ? WHERE extension = ?', ['yes', '1001']]);
    expect(ex.mock.calls[0][2]).toBeUndefined(); // no target: the default app pool
    ex.mockRejectedValueOnce(dbError(1142));
    expect(await pbx.setUsersWebrtcFlag('1001', 'no')).toBe(false);
  });

  it("the softphone profile carries the DTLS certificate keywords the readiness fallback judges by", async () => {
    const pem = pbx.ISSABEL_DTLS_CERTIFICATE;
    route([
      [
        /FROM sip WHERE id = \? AND keyword IN/,
        () => [
          { keyword: 'secret', data: 'x' },
          { keyword: 'dtls_cert_file', data: pem },
          { keyword: 'dtls_auto_generate_cert', data: 'no' },
          { keyword: 'allow', data: null },
        ],
      ],
    ]);
    expect(await pbx.getExtensionSipProfile('1001')).toEqual({ secret: 'x', dtls_cert_file: pem, dtls_auto_generate_cert: 'no', allow: '' });
    const [sql, params, target] = q.mock.calls[0];
    expect(sql).toContain("'dtls_cert_file'");
    expect(sql).toContain("'dtls_private_key'");
    expect(sql).toContain("'dtls_auto_generate_cert'");
    expect(params).toEqual(['1001']);
    expect(target).toBe('pbx');
  });
});

describe('getPbxDefaultCodecs', () => {
  it('reads FreePBX priorities in order', async () => {
    route([[/kvstore_Sipsettings/, () => ({ val: '{"alaw": 2, "opus": 1, "ulaw": 3}' })]]);
    expect(await pbx.getPbxDefaultCodecs()).toEqual(['opus', 'alaw', 'ulaw']);
  });

  it('is [] on Issabel (no kvstore table) and null on a real outage', async () => {
    route([[/kvstore_Sipsettings/, () => { throw dbError(1146); }]]);
    expect(await pbx.getPbxDefaultCodecs()).toEqual([]);
    route([[/kvstore_Sipsettings/, () => { throw dbError(2013); }]]);
    expect(await pbx.getPbxDefaultCodecs()).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// users
// ---------------------------------------------------------------------------

describe('authenticateUser', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: 7,
    username: 'alice',
    extension: '1001',
    name: 'Alice A',
    role: 'agent',
    is_active: 1,
    password_hash: '',
    ...over,
  });

  it('accepts a Python $2b$ hash, falls back to the extension, returns name and stamps the login', async () => {
    const hash = await users.hashUserPassword('s3cret');
    route([
      [/WHERE username = \?/, () => null],
      [/WHERE extension = \?/, () => row({ password_hash: hash.replace(/^\$2a\$/, '$2b$') })],
      [/^UPDATE users SET last_login_at/, () => ({ affectedRows: 1 })],
    ]);
    expect(await users.authenticateUser(' 1001 ', 's3cret')).toEqual({
      id: 7,
      username: 'alice',
      extension: '1001',
      name: 'Alice A',
      role: 'agent',
    });
    expect(executed()).toContain('UPDATE users SET last_login_at = NOW() WHERE id = ?');
  });

  it('refuses inactive accounts and wrong passwords', async () => {
    const hash = await users.hashUserPassword('s3cret');
    route([[/WHERE username = \?/, () => row({ password_hash: hash, is_active: 0 })]]);
    expect(await users.authenticateUser('alice', 's3cret')).toBeNull();
    route([[/WHERE username = \?/, () => row({ password_hash: hash })]]);
    expect(await users.authenticateUser('alice', 'nope')).toBeNull();
  });
});

describe('getUserLiveScope', () => {
  it('unions user_groups and group_agents membership and puts the own extension first', async () => {
    route([
      [/SELECT extension FROM users WHERE id/, () => ({ extension: '1001' })],
      [/FROM user_groups WHERE user_id = \? UNION SELECT group_id FROM group_agents/, (p) => {
        expect(p).toEqual([5, '1001']);
        return [{ group_id: 1 }, { group_id: 2 }];
      }],
      [/SELECT DISTINCT agent_ext FROM group_agents/, () => [{ agent_ext: '1002' }, { agent_ext: '1001' }, { agent_ext: '1003' }]],
      [/SELECT DISTINCT q.extension FROM group_queues/, () => [{ extension: '600' }, { extension: 601 }]],
    ]);
    expect(await users.getUserLiveScope(5)).toEqual({
      agent_extensions: ['1001', '1002', '1003'],
      queue_names: ['600', '601'],
      group_ids: [1, 2],
    });
  });

  it('narrows to the own extension on a DB error', async () => {
    route([
      [/SELECT extension FROM users WHERE id/, () => ({ extension: '1001' })],
      [/UNION/, () => { throw dbError(2013); }],
    ]);
    expect(await users.getUserLiveScope(5)).toEqual({ agent_extensions: ['1001'], queue_names: [], group_ids: [] });
  });
});

describe('createUser', () => {
  it('refuses a duplicate username without inserting', async () => {
    route([[/WHERE username = \?/, () => ({ id: 1 })]]);
    expect(await users.createUser('alice', 'pw')).toBeNull();
    expect(ex).not.toHaveBeenCalled();
  });

  it('stores a bcrypt hash, defaults the role, and sets the monitor modes', async () => {
    route([
      [/WHERE (username|extension) = \?/, () => null],
      [/^INSERT INTO users/, () => ({ insertId: 42, affectedRows: 1 })],
      [/user_monitor_modes/, () => ({ affectedRows: 1 })],
    ]);
    expect(await users.createUser(' bob ', 'pw', { role: 'nonsense', extension: ' 1005 ' })).toBe(42);
    const ins = ex.mock.calls.find((c) => /^INSERT INTO users/.test(c[0]));
    expect(ins[1][0]).toBe('bob');
    expect(ins[1][1]).toBe('1005');
    expect(String(ins[1][2])).toMatch(/^\$2[aby]\$12\$/);
    expect(ins[1][4]).toBe('supervisor');
    const modes = ex.mock.calls.filter((c) => /^INSERT INTO user_monitor_modes/.test(c[0])).map((c) => c[1][1]);
    expect(modes).toEqual(['listen']);
  });
});

// ---------------------------------------------------------------------------
// groups
// ---------------------------------------------------------------------------

describe('getGroupsList', () => {
  it('returns OpDesk membership (user_groups only) for every visible group', async () => {
    route([
      [/SELECT id, name FROM groups WHERE name NOT LIKE 'user\\_%'/, () => [{ id: 1, name: 'A' }, { id: 2, name: 'B' }]],
      [/FROM group_agents WHERE group_id IN/, () => [{ group_id: 1, agent_ext: '1001' }]],
      [/FROM group_queues gq JOIN queues/, () => [{ group_id: 2, extension: '600', queue_name: 'Sales' }]],
      [/FROM user_groups WHERE group_id IN/, () => [{ group_id: 1, user_id: 9 }]],
    ]);
    expect(await groups.getGroupsList()).toEqual([
      { id: 1, name: 'A', agent_extensions: ['1001'], queues: [], user_ids: [9] },
      { id: 2, name: 'B', agent_extensions: [], queues: [{ extension: '600', queue_name: 'Sales' }], user_ids: [] },
    ]);
  });
});

describe('setGroupQueues', () => {
  it('skips the default queue and creates queue rows inside one transaction', async () => {
    route([[/./, () => ({ affectedRows: 1 })]]);
    expect(await groups.setGroupQueues(3, ['600', 'default', ' ', 601])).toBe(true);
    expect(withTx).toHaveBeenCalledTimes(1);
    const linked = ex.mock.calls.filter((c) => /^INSERT INTO group_queues/.test(c[0])).map((c) => c[1][1]);
    expect(linked).toEqual(['600', '601']);
  });

  it('rolls back (returns false) when a row fails', async () => {
    route([
      [/^DELETE FROM group_queues/, () => ({ affectedRows: 0 })],
      [/^INSERT INTO queues/, () => ({ affectedRows: 1 })],
      [/^INSERT INTO group_queues/, () => { throw dbError(1452); }],
    ]);
    expect(await groups.setGroupQueues(3, ['600'])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// platform
// ---------------------------------------------------------------------------

describe('sipPushBindingHash', () => {
  it("joins with '\\n' exactly as the stored hashes were computed", () => {
    // hashlib.sha256('\n'.join((ext, provider, prid, param or ''))) from Python.
    expect(platform.sipPushBindingHash('1001', 'fcm', 'tok123', null)).toBe(
      '43fc86277ff654b2db885605e4d816a2ce2c67b713a7d24455b19bfddb776430',
    );
    expect(platform.sipPushBindingHash('1001', 'apns', 'tok123', 'com.app.voip')).toBe(
      '3bf52006699f061a3d8085367426b56549a1d2362a4aafd955d9420480d8faee',
    );
  });
});

describe('listSipPushBindings', () => {
  it('accepts the positional extension and adds no LIMIT', async () => {
    route([[/FROM sip_push_bindings/, () => []]]);
    await platform.listSipPushBindings('1001');
    expect(q.mock.calls[0][0]).toMatch(/WHERE extension = \? ORDER BY last_seen_at DESC$/);
    expect(q.mock.calls[0][1]).toEqual(['1001']);
    await platform.listSipPushBindings({ limit: 10 });
    expect(q.mock.calls[1][0]).toMatch(/LIMIT \?$/);
  });
});

describe('API keys', () => {
  it('creates opd_ keys with a 12-char prefix, a SHA-256 hash and Python-formatted scopes', async () => {
    let inserted: unknown[] = [];
    route([
      [/^INSERT INTO api_keys/, (p) => {
        inserted = p;
        return { insertId: 3, affectedRows: 1 };
      }],
      [/FROM api_keys WHERE id = \?/, () => ({
        id: 3, name: 'n', key_prefix: inserted[1], key_hash: inserted[2], scopes: inserted[3], enabled: 1,
        created_by: 1, last_used_at: null, expires_at: new Date(2027, 0, 2, 0, 0, 0), created_at: new Date(2026, 9, 25, 12, 0, 0),
      })],
    ]);
    const key = await platform.createApiKey('n', ['cdr:read', 'calls:write'], { createdBy: 1, expiresAt: '2027-01-02' });
    expect(key?.key).toMatch(/^opd_[0-9a-f]{40}$/);
    expect(inserted[1]).toBe(String(key?.key).slice(0, 12));
    expect(inserted[2]).toBe(platform.hashApiKey(String(key?.key)));
    expect(inserted[3]).toBe('["cdr:read", "calls:write"]');
    expect(inserted[5]).toBe('2027-01-02 00:00:00');
    expect(key).toMatchObject({ enabled: true, scopes: ['cdr:read', 'calls:write'], expires_at: '2027-01-02T00:00:00' });
    expect(key).not.toHaveProperty('key_hash');
  });

  it('lookupApiKey ignores keys without the opd_ prefix', async () => {
    expect(await platform.lookupApiKey('xyz_abc')).toBeNull();
    expect(q1).not.toHaveBeenCalled();
    expect(platform.hashApiKey('opd_abc')).toBe('e8fbcfc9302f56dc7a8ce34de28dded9e69024d6618eac1aa8491129ecce08e7');
  });

  it('normalizeExpiry handles dates, ISO datetimes and blanks', () => {
    expect(platform.normalizeExpiry('2027-01-02T10:11:12.345Z')).toBe('2027-01-02 10:11:12');
    expect(platform.normalizeExpiry('2027-01-02')).toBe('2027-01-02 00:00:00');
    expect(platform.normalizeExpiry('  ')).toBeNull();
  });
});

describe('webhook deliveries', () => {
  it('lists newest first with a lookahead row for has_more and a clamped limit', async () => {
    route([[/FROM webhook_deliveries/, (p) => {
      expect(p[p.length - 1]).toBe(201); // limit clamped to 200, +1 lookahead
      return Array.from({ length: 201 }, (_, i) => ({ id: 300 - i, success: 1, truncated: 0, created_at: new Date(2026, 0, 1) }));
    }]]);
    const [rows, more] = await platform.listWebhookDeliveries({ limit: 999, afterId: 301, dateTo: '2026-01-31' });
    expect(rows).toHaveLength(200);
    expect(more).toBe(true);
    expect(rows[0]).toMatchObject({ success: true, truncated: false, created_at: '2026-01-01T00:00:00' });
    expect(q.mock.calls[0][0]).toMatch(/created_at < DATE_ADD\(\?, INTERVAL 1 DAY\) AND id < \?/);
  });

  it('clips oversized bodies and flags a clipped request body', async () => {
    route([[/^INSERT INTO webhook_deliveries/, () => ({ insertId: 9, affectedRows: 1 })]]);
    const big = 'x'.repeat(platform.DELIVERY_BODY_MAX + 5);
    expect(await platform.insertWebhookDelivery({ url: 'https://crm/x', request_body: big, call_id: 'L1' })).toBe(9);
    const [sql, p] = ex.mock.calls[0];
    const cols = /\(([^)]*)\) VALUES/.exec(String(sql))![1].split(', ');
    const at = (c: string) => p[cols.indexOf(c)];
    expect(at('call_id')).toBe('L1');
    expect(String(at('request_body')).endsWith('…[truncated]')).toBe(true);
    expect(at('truncated')).toBe(1);
    // An untracked attempt is a finished row: failed, one attempt, no retry budget.
    expect([at('status'), at('attempts'), at('max_attempts')]).toEqual(['failed', 1, 1]);
  });

  it('enqueues a pending row under a lease with a fresh idempotency key; a clipped body gets one attempt', async () => {
    route([[/^INSERT INTO webhook_deliveries/, () => ({ insertId: 21, affectedRows: 1 })]]);
    const queued = await platform.enqueueWebhookDelivery({ url: 'https://crm/x', requestBody: '{}', maxAttempts: 5, triggerKind: 'wrapup' });
    expect(queued).toEqual({ id: 21, delivery_uuid: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    const [sql, p] = ex.mock.calls[0];
    expect(sql).toMatch(/next_attempt_at\) VALUES \(.*DATE_ADD\(NOW\(\), INTERVAL \? SECOND\)\)$/);
    expect(p.slice(-5)).toEqual([queued!.delivery_uuid, 'pending', 0, 5, platform.DELIVERY_LEASE_SECONDS]);
    expect(p).toContain('wrapup');
    await platform.enqueueWebhookDelivery({ url: 'https://crm/x', requestBody: 'x'.repeat(platform.DELIVERY_BODY_MAX + 1), maxAttempts: 5 });
    expect(ex.mock.calls[1][1].slice(-2)).toEqual([1, platform.DELIVERY_LEASE_SECONDS]);
    ex.mockRejectedValueOnce(dbError(1054, "Unknown column 'delivery_uuid'"));
    expect(await platform.enqueueWebhookDelivery({ url: 'x' })).toBeNull();
  });

  it('claims due rows in one transaction: lock, count the attempt, lease, re-read', async () => {
    withTx.mockImplementation(async (fn: (c: unknown) => unknown) => fn(CONN));
    route([
      [/^SELECT id FROM webhook_deliveries WHERE status = 'pending'.*FOR UPDATE$/, () => [{ id: 4 }, { id: 5 }]],
      [/^UPDATE webhook_deliveries SET attempts = attempts \+ 1/, () => ({ affectedRows: 2 })],
      [/^SELECT .*request_body.* FROM webhook_deliveries WHERE id IN \(\?, \?\)/, () => [{ id: 4, success: 0, truncated: 0 }]],
    ]);
    expect(await platform.claimWebhookDeliveries(500)).toEqual([{ id: 4, success: false, truncated: false }]);
    expect(q.mock.calls[0][1]).toEqual([200]);
    expect(ex.mock.calls[0][1]).toEqual([platform.DELIVERY_LEASE_SECONDS, 4, 5]);
    expect(ex.mock.calls[0][2]).toBe(CONN);
    withTx.mockRejectedValueOnce(dbError(1146));
    expect(await platform.claimWebhookDeliveries()).toEqual([]);
  });

  it('marks an attempt: delivered, pending with a backoff, abandoned or failed', async () => {
    route([[/^UPDATE webhook_deliveries/, () => ({ affectedRows: 1 })]]);
    await platform.markWebhookDeliveryAttempt(7, { delivered: true, statusCode: 200, countAttempt: true });
    await platform.markWebhookDeliveryAttempt(7, { delivered: false, statusCode: 503, error: 'busy', retryIn: 120, retryable: true });
    await platform.markWebhookDeliveryAttempt(7, { delivered: false, statusCode: 500, retryable: true });
    await platform.markWebhookDeliveryAttempt(7, { delivered: false, statusCode: 422, retryable: false });
    const calls = ex.mock.calls.map(([sql, p]) => [String(sql), p as unknown[]]);
    expect(calls[0][0]).toMatch(/^UPDATE webhook_deliveries SET attempts = attempts \+ 1, status = \?.*next_attempt_at = NULL, delivered_at = NOW\(\)/);
    expect(calls[0][1][0]).toBe('delivered');
    expect(calls[1][0]).toMatch(/next_attempt_at = DATE_ADD\(NOW\(\), INTERVAL \? SECOND\), delivered_at = NULL/);
    expect(calls[1][1]).toEqual(['pending', 0, 503, null, 'busy', null, 120, 7]);
    expect(calls[2][1][0]).toBe('abandoned');
    expect(calls[3][1][0]).toBe('failed');
    expect(calls[1][0]).not.toMatch(/attempts = attempts/);
  });

  it('requeue never revives a delivered or clipped row; prune never drops a pending one', async () => {
    route([
      [/^UPDATE webhook_deliveries SET status = 'pending'/, () => ({ affectedRows: 0 })],
      [/^DELETE FROM webhook_deliveries/, () => ({ affectedRows: 3 })],
    ]);
    expect(await platform.requeueWebhookDelivery(9)).toBe(false);
    expect(executed()[0]).toMatch(/WHERE id = \? AND status <> 'delivered' AND truncated = 0$/);
    expect(ex.mock.calls[0][1]).toEqual([3, 9]);
    expect(await platform.pruneWebhookDeliveries(10)).toBe(3);
    expect(executed()[1]).toMatch(/WHERE status <> 'pending' AND created_at </);
  });

  it('status filter, zero-filled counts, and facets that ignore their own filter', async () => {
    route([
      [/^SELECT status, COUNT/, () => [{ status: 'failed', n: 2 }, { status: 'bogus', n: 1 }]],
      [/^SELECT status AS v/, () => [{ v: 'failed', n: 2 }, { v: 'pending', n: 1 }]],
      [/^SELECT call_type AS v/, () => [{ v: 'inbound', n: 3 }, { v: null, n: 1 }]],
      [/^SELECT id, created_at/, () => []],
    ]);
    expect(await platform.webhookDeliveryCounts()).toEqual({ pending: 0, delivered: 0, failed: 2, abandoned: 0 });
    const facets = await platform.webhookDeliveryFacets({ status: 'failed', callType: 'inbound' });
    expect(facets).toEqual({ status: { failed: 2, pending: 1 }, call_type: { inbound: 3 } });
    const sqls = q.mock.calls.map((c) => [String(c[0]), c[1]]);
    expect(sqls[1]).toEqual([expect.stringMatching(/WHERE call_type = \? GROUP BY status$/), ['inbound']]);
    expect(sqls[2]).toEqual([expect.stringMatching(/WHERE status = \? GROUP BY call_type$/), ['failed']]);
    await platform.listWebhookDeliveries({ status: 'unresolved', search: '10%' });
    expect(String(q.mock.calls[3][0])).toMatch(/status IN \('pending', 'failed', 'abandoned'\)/);
    expect(q.mock.calls[3][1]).toContain('%10\\%%');
  });
});

describe('contacts', () => {
  it('pages alphabetically with a (name, id) keyset and searches the number by its digits', async () => {
    const ks = (pool.keysetPage as jest.Mock).mockResolvedValue({ items: [{ id: 1 }], next_cursor: 'c' });
    expect(await platform.contactsPage({ search: '+20 100', limit: 2, cursor: 'x' })).toEqual({ items: [{ id: 1 }], next_cursor: 'c' });
    expect(ks).toHaveBeenCalledWith(
      'app',
      expect.stringContaining('external_id, source_system'),
      'contacts',
      ['(name LIKE ? OR company LIKE ? OR phone LIKE ? OR phone_key LIKE ?)'],
      ['%+20 100%', '%+20 100%', '%+20 100%', '%20100%'],
      'name ASC, id ASC',
      ['name', 'id'],
      2,
      'x',
    );
    await platform.contactsPage({ search: 'ali_' });
    expect(ks.mock.calls[1][3]).toEqual(['(name LIKE ? OR company LIKE ? OR phone LIKE ?)']);
    expect(ks.mock.calls[1][4]).toEqual(['%ali\\_%', '%ali\\_%', '%ali\\_%']);
    ks.mockRejectedValueOnce(new Error('down'));
    expect(await platform.contactsPage()).toEqual({ items: [], next_cursor: null });
  });

  it('upsert: precedence manual > api > crm, external id before number, a taken number is a skip', async () => {
    let existing: Record<string, unknown> | null = null;
    route([
      [/^SELECT .* FROM contacts WHERE source_system=\? AND external_id=\?/, () => null],
      [/^SELECT .* FROM contacts WHERE phone_key=\?/, () => existing],
      [/^INSERT INTO contacts/, () => ({ insertId: 11, affectedRows: 1 })],
      [/^UPDATE contacts/, () => ({ affectedRows: 1 })],
    ]);
    expect(await platform.contactUpsert('A', '1', '1', { source: 'api', externalId: 'e', sourceSystem: 'hub' })).toEqual({
      id: 11,
      action: 'created',
      error: null,
    });
    existing = { id: 4, source: 'manual' };
    expect(await platform.contactUpsert('A', '1', '1', { source: 'api' })).toEqual({
      id: 4,
      action: 'skipped',
      error: "existing contact is source 'manual'",
    });
    existing = { id: 4, source: 'crm' };
    expect(await platform.contactUpsert('A', '1', '1', { source: 'api' })).toEqual({ id: 4, action: 'updated', error: null });
    existing = { id: 4, source: 'api' };
    expect(await platform.contactUpsert('A', '1', '1', { source: 'manual' })).toMatchObject({ action: 'updated' });
    ex.mockRejectedValueOnce(dbError(1062, 'Duplicate entry'));
    expect(await platform.contactUpsert('A', '1', '1', { source: 'manual' })).toEqual({
      id: null,
      action: 'skipped',
      error: 'phone number belongs to another contact',
    });
  });
});

describe('getSetting', () => {
  it('returns the fallback for a missing or empty value', async () => {
    route([[/FROM OpDesk_settings/, () => ({ setting_value: '' })]]);
    expect(await platform.getSetting('X', 'dflt')).toBe('dflt');
    route([[/FROM OpDesk_settings/, () => null]]);
    expect(await platform.getSetting('X')).toBeNull();
  });
});

describe('pruneStaleDeviceTokens', () => {
  it('prunes device tokens and RFC 8599 bindings together', async () => {
    route([
      [/^DELETE FROM device_tokens/, () => ({ affectedRows: 2 })],
      [/^DELETE FROM sip_push_bindings/, () => ({ affectedRows: 3 })],
    ]);
    expect(await platform.pruneStaleDeviceTokens(90)).toBe(5);
  });
});

describe('updateContact', () => {
  it('tells "no such id" from "nothing changed" and a duplicate number', async () => {
    route([
      [/^UPDATE contacts/, () => ({ affectedRows: 0 })],
      [/SELECT 1 AS found FROM contacts/, () => ({ found: 1 })],
    ]);
    expect(await platform.updateContact(1, 'A', '1', '1')).toBe(true);
    route([
      [/^UPDATE contacts/, () => ({ affectedRows: 0 })],
      [/SELECT 1 AS found FROM contacts/, () => null],
    ]);
    expect(await platform.updateContact(1, 'A', '1', '1')).toBe(false);
    route([[/^UPDATE contacts/, () => { throw dbError(1062); }]]);
    expect(await platform.updateContact(1, 'A', '1', '1')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// ops
// ---------------------------------------------------------------------------

describe('syncAgentsFromExtensions', () => {
  beforeEach(() => route([[/./, () => ({ affectedRows: 1 })]]));

  it('never prunes unless asked', async () => {
    await ops.syncAgentsFromExtensions(['1001', ' 1002 '], { '1001': 'Alice' });
    expect(executed().filter((s) => /DELETE/.test(s))).toEqual([]);
    expect(ex.mock.calls.map((c) => c[1])).toEqual([['1001', 'Alice'], ['1002', '1002']]);
  });

  it('prunes what is not in the list when prune is set (positional true = Python prune=True)', async () => {
    await ops.syncAgentsFromExtensions(['1001'], {}, true);
    expect(executed()).toContain('DELETE FROM agents WHERE extension NOT IN (?)');
  });

  it('an empty list does nothing unless pruneAllWhenEmpty', async () => {
    await ops.syncAgentsFromExtensions([], {}, { prune: true });
    expect(ex).not.toHaveBeenCalled();
    await ops.syncAgentsFromExtensions([], {}, { prune: true, pruneAllWhenEmpty: true });
    expect(executed()).toEqual(['DELETE FROM agents']);
  });
});

describe('syncQueuesFromList', () => {
  it("skips 'default' and never prunes it", async () => {
    route([[/./, () => ({ affectedRows: 1 })]]);
    await ops.syncQueuesFromList(['600', 'Default'], null, { prune: true });
    expect(ex.mock.calls[0][1]).toEqual(['600', '600']);
    expect(executed()[1]).toBe("DELETE FROM queues WHERE extension NOT IN (?) AND LOWER(extension) <> 'default'");
  });
});

describe('pause reasons', () => {
  const reason = (over: Record<string, unknown>) => ({ id: 1, code: 'lunch', label: 'Lunch', is_active: 1, is_system: 0, ...over });

  it('pauseReasonForNotReady accepts only active, non-system, existing codes', async () => {
    route([[/FROM pause_reasons WHERE code = \?/, (p) => ({
      lunch: reason({}),
      old: reason({ code: 'old', is_active: 0 }),
      __WRAPUP: reason({ code: '__WRAPUP', is_system: 1 }),
    } as Record<string, unknown>)[String(p[0])] ?? null]]);
    expect(await ops.pauseReasonForNotReady('lunch')).toMatchObject({ code: 'lunch' });
    expect(await ops.isValidNotReadyReason(' lunch ')).toBe(true);
    expect(await ops.isValidNotReadyReason('old')).toBe(false);
    expect(await ops.isValidNotReadyReason('__WRAPUP')).toBe(false);
    expect(await ops.isValidNotReadyReason('nope')).toBe(false);
    expect(await ops.isValidNotReadyReason('')).toBe(false);
  });

  it('pauseReasonList honours activeOnly / includeSystem', async () => {
    route([[/FROM pause_reasons/, () => []]]);
    await ops.pauseReasonList();
    await ops.pauseReasonList({ activeOnly: true, includeSystem: false });
    expect(q.mock.calls[0][0]).not.toMatch(/WHERE/);
    expect(q.mock.calls[1][0]).toMatch(/WHERE is_active = 1 AND is_system = 0 ORDER BY sort_order, label/);
  });

  it('pauseReasonUpdate refuses system rows, missing rows and empty updates', async () => {
    expect(await ops.pauseReasonUpdate(1, { code: 'x', is_system: 0 })).toBe(false);
    route([[/SELECT is_system FROM pause_reasons/, () => ({ is_system: 1 })]]);
    expect(await ops.pauseReasonUpdate(1, { label: 'X' })).toBe(false);
    route([[/SELECT is_system FROM pause_reasons/, () => null]]);
    expect(await ops.pauseReasonUpdate(1, { label: 'X' })).toBe(false);
    route([
      [/SELECT is_system FROM pause_reasons/, () => ({ is_system: 0 })],
      [/^UPDATE pause_reasons/, () => ({ affectedRows: 0 })],
    ]);
    expect(await ops.pauseReasonUpdate(1, { label: 'X', productive: 'yes', sort_order: '' })).toBe(true);
    const upd = ex.mock.calls.find((c) => /^UPDATE pause_reasons/.test(c[0]));
    expect(upd[0]).toBe('UPDATE pause_reasons SET label = ?, productive = ?, sort_order = ? WHERE id = ? AND is_system = 0');
    expect(upd[1]).toEqual(['X', 1, 100, 1]);
  });

  it('sort_order 0 is kept as 0 on create and update; blank means the default 100', async () => {
    route([[/^INSERT INTO pause_reasons/, () => ({ insertId: 9, affectedRows: 1 })]]);
    expect(await ops.pauseReasonCreate({ code: 'first', label: 'First', sort_order: 0 })).toBe(9);
    expect(ex.mock.calls[0][1][4]).toBe(0);
    expect(await ops.pauseReasonCreate({ code: 'blank', label: 'Blank', sort_order: '' })).toBe(9);
    expect(ex.mock.calls[1][1][4]).toBe(100);
    expect(await ops.pauseReasonCreate({ code: 'bad', label: 'Bad', sort_order: 'x' })).toBeNull();
    route([
      [/SELECT is_system FROM pause_reasons/, () => ({ is_system: 0 })],
      [/^UPDATE pause_reasons/, () => ({ affectedRows: 1 })],
    ]);
    expect(await ops.pauseReasonUpdate(1, { sort_order: 0 })).toBe(true);
    expect(ex.mock.calls.find((c) => /^UPDATE pause_reasons/.test(c[0]))?.[1]).toEqual([0, 1]);
  });

  it('pauseReasonCreate takes Python positional args or a fields object, always non-system', async () => {
    route([[/^INSERT INTO pause_reasons/, () => ({ insertId: 8, affectedRows: 1 })]]);
    expect(await ops.pauseReasonCreate(' coffee ', 'Coffee', true, '#fff', '15', false)).toBe(8);
    expect(ex.mock.calls[0][1]).toEqual(['coffee', 'Coffee', 1, '#fff', 15, 0]);
    expect(await ops.pauseReasonCreate({ code: 'tea', label: 'Tea' })).toBe(8);
    expect(ex.mock.calls[1][1]).toEqual(['tea', 'Tea', 0, null, 100, 1]);
    expect(ex.mock.calls[1][0]).toMatch(/VALUES \(\?, \?, \?, \?, \?, \?, 0\)$/);
    expect(await ops.pauseReasonCreate('', 'x')).toBeNull();
  });
});

describe('agentActivityTransition', () => {
  it('closes the open segment and opens the next one in one transaction', async () => {
    route([
      [/^UPDATE agent_activity/, () => ({ affectedRows: 1 })],
      [/^INSERT INTO agent_activity/, () => ({ insertId: 77, affectedRows: 1 })],
    ]);
    expect(await ops.agentActivityTransition(' 1001 ', 'not_ready', { reasonCode: 'lunch' })).toBe(77);
    expect(withTx).toHaveBeenCalledTimes(1);
    expect(ex.mock.calls[1][1]).toEqual(['1001', 'not_ready', 'lunch', null, null, 'ui']);
  });

  it('logout (null state) only closes', async () => {
    route([[/^UPDATE agent_activity/, () => ({ affectedRows: 1 })]]);
    expect(await ops.agentActivityTransition('1001', null)).toBeNull();
    expect(ex).toHaveBeenCalledTimes(1);
  });
});

describe('supervision', () => {
  it('getSupervisionForTarget reads one monitored call oldest first', async () => {
    route([[/FROM call_supervision\s+WHERE target_linkedid = \?/, (p) => {
      expect(p).toEqual(['1700000000.1']);
      return [{ spy_linkedid: 's1', mode: 'listen' }];
    }]]);
    expect(await ops.getSupervisionForTarget('1700000000.1')).toEqual([{ spy_linkedid: 's1', mode: 'listen' }]);
    expect(await ops.getSupervisionForTarget('')).toEqual([]);
  });

  it('getSupervisionBySpyKeys keys rows by both spy ids', async () => {
    route([[/FROM call_supervision/, () => [{ spy_linkedid: 'L', spy_uniqueid: 'U', mode: 'barge' }]]]);
    const out = await ops.getSupervisionBySpyKeys(['L', null, 'U']);
    expect(Object.keys(out).sort()).toEqual(['L', 'U']);
  });

  it('recordSupervision coerces an unknown mode to listen', async () => {
    route([[/^INSERT INTO call_supervision/, () => ({ affectedRows: 1 })]]);
    expect(await ops.recordSupervision('S1', { mode: 'spy', targetLinkedid: 'T1' })).toBe(true);
    expect(ex.mock.calls[0][1]).toEqual(['S1', null, 'T1', null, null, 'listen']);
  });
});
