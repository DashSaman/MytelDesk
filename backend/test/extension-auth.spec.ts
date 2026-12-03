/**
 * core/extension-auth: sign-in with the extension's own SIP secret, over a mocked db-manager and
 * pool. No AMI, no database, no host command. The SIP secrets of these tests are test data.
 */

const settings: Record<string, string> = {};

jest.mock('../src/db/db-manager', () => ({
  extensionExistsInPbx: jest.fn(),
  getExtensionSecretFromDb: jest.fn(),
  getExtensionNamesFromDb: jest.fn(),
  getSetting: jest.fn(async (key: string, fallback: string | null = null) => (key in settings ? settings[key] : fallback)),
  getUserByExtension: jest.fn(),
  getUserByUsername: jest.fn(),
  updateLastLogin: jest.fn(),
}));
jest.mock('../src/db/pool', () => ({ execute: jest.fn(), queryOne: jest.fn(), withTransaction: jest.fn() }));
jest.mock('../src/db/manager/users', () => ({ hashUserPassword: jest.fn(async () => '$2b$12$unusable') }));

import * as dbm from '../src/db/db-manager';
import { execute, queryOne, withTransaction } from '../src/db/pool';
import { hashUserPassword } from '../src/db/manager/users';
import {
  EXTENSION_PROVIDER,
  ensureExtensionOperator,
  extensionShaped,
  extensionSignInDisabled,
  isExtensionSourced,
  sameSecretConstantTime,
  verifyExtensionSecret,
} from '../src/core/extension-auth';

const mocked = (fn: unknown) => fn as jest.Mock;
const EXT = '106';
const SECRET = 'Saba@1365';
const CRED = { extension: EXT, name: 'OPG' };
const OPERATOR = { id: 9, username: EXT, name: 'OPG', role: 'agent', extension: EXT, is_active: 1 };

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(settings)) delete settings[k];
  delete process.env.EXTENSION_SIGNIN;
  mocked(withTransaction).mockImplementation(async (task: (conn: unknown) => Promise<void>) => task({}));
  mocked(dbm.extensionExistsInPbx).mockResolvedValue(true);
  mocked(dbm.getExtensionSecretFromDb).mockResolvedValue(SECRET);
  mocked(dbm.getExtensionNamesFromDb).mockResolvedValue({ [EXT]: 'OPG', '107': 'Manager' });
  mocked(dbm.getUserByExtension).mockResolvedValue(null);
  mocked(dbm.getUserByUsername).mockResolvedValue(null);
  mocked(dbm.updateLastLogin).mockResolvedValue(undefined);
  mocked(queryOne).mockResolvedValue(null);
  mocked(execute).mockResolvedValue({ affectedRows: 1, insertId: 9 });
});

describe('pure helpers', () => {
  test('extensionShaped: an extension number is digits only, trimmed; nothing else is', () => {
    expect(extensionShaped('106')).toBe(true);
    expect(extensionShaped(' 106 ')).toBe(true);
    for (const bad of ['', 'ann', '10a', '106w', 'panel:4', '-106', '1'.repeat(13), null, undefined]) {
      expect(extensionShaped(bad)).toBe(false);
    }
  });

  test('sameSecretConstantTime: equal secrets only, and an empty one is never equal', () => {
    expect(sameSecretConstantTime(SECRET, SECRET)).toBe(true);
    expect(sameSecretConstantTime(SECRET, 'Saba@1366')).toBe(false);
    expect(sameSecretConstantTime('', '')).toBe(false);
    expect(sameSecretConstantTime(null, null)).toBe(false);
    expect(sameSecretConstantTime(SECRET, '')).toBe(false);
    expect(sameSecretConstantTime('', SECRET)).toBe(false);
    expect(sameSecretConstantTime('ab', 'abc')).toBe(false);
    // It never throws, whatever comes in.
    expect(() => sameSecretConstantTime(undefined, {})).not.toThrow();
  });

  test('extensionSignInDisabled: on unless the setting (or the variable) says false, 0 or no', async () => {
    expect(await extensionSignInDisabled()).toBe(false);
    settings.EXTENSION_SIGNIN = 'true';
    expect(await extensionSignInDisabled()).toBe(false);
    for (const off of ['false', '0', 'no', ' No ']) {
      settings.EXTENSION_SIGNIN = off;
      expect(await extensionSignInDisabled()).toBe(true);
    }
    delete settings.EXTENSION_SIGNIN;
    process.env.EXTENSION_SIGNIN = 'false';
    expect(await extensionSignInDisabled()).toBe(true);
  });
});

describe('verifyExtensionSecret', () => {
  test('the extension and its SIP secret: the extension and its PBX display name', async () => {
    await expect(verifyExtensionSecret(' 106 ', SECRET)).resolves.toEqual(CRED);
    expect(dbm.extensionExistsInPbx).toHaveBeenCalledWith(EXT);
    expect(dbm.getExtensionSecretFromDb).toHaveBeenCalledWith(EXT);
  });

  test('a display name the PBX does not have reads as null', async () => {
    mocked(dbm.getExtensionNamesFromDb).mockResolvedValue({ '107': 'Manager' });
    await expect(verifyExtensionSecret(EXT, SECRET)).resolves.toEqual({ extension: EXT, name: null });
  });

  test('not an extension number, or an empty password: null, and the PBX is not asked', async () => {
    for (const [login, password] of [['ann', SECRET], ['106w', SECRET], [EXT, ''], [EXT, null]]) {
      await expect(verifyExtensionSecret(login, password)).resolves.toBeNull();
    }
    expect(dbm.extensionExistsInPbx).not.toHaveBeenCalled();
  });

  test('an extension the PBX does not have, or a PBX database that cannot be read: null, and the secret is never read', async () => {
    for (const answer of [false, null]) {
      mocked(dbm.extensionExistsInPbx).mockResolvedValue(answer);
      await expect(verifyExtensionSecret(EXT, SECRET)).resolves.toBeNull();
    }
    expect(dbm.getExtensionSecretFromDb).not.toHaveBeenCalled();
  });

  test('a missing secret or another one: null', async () => {
    for (const stored of [null, '', 'another-secret']) {
      mocked(dbm.getExtensionSecretFromDb).mockResolvedValue(stored);
      await expect(verifyExtensionSecret(EXT, SECRET)).resolves.toBeNull();
    }
  });
});

describe('ensureExtensionOperator', () => {
  test('an operator the administrator bound to the extension signs in as that account, and nothing is created', async () => {
    const bound = { id: 7, username: 'reception', name: 'Reception', role: 'agent', extension: EXT, is_active: 1 };
    mocked(dbm.getUserByExtension).mockResolvedValue(bound);
    const out = await ensureExtensionOperator(CRED);
    expect(out).toEqual(bound);
    expect(dbm.updateLastLogin).toHaveBeenCalledWith(7);
    expect(execute).not.toHaveBeenCalled();
    expect(queryOne).not.toHaveBeenCalled();
    expect(hashUserPassword).not.toHaveBeenCalled();
  });

  test('the secret never opens a supervisor\'s or an administrator\'s desk, nor a switched-off operator', async () => {
    for (const bound of [
      { id: 7, username: 'boss', name: 'Boss', role: 'supervisor', extension: EXT, is_active: 1 },
      { id: 8, username: 'root', name: 'Root', role: 'admin', extension: EXT, is_active: 1 },
      { id: 6, username: 'off', name: 'Off', role: 'agent', extension: EXT, is_active: 0 },
    ]) {
      mocked(dbm.getUserByExtension).mockResolvedValue(bound);
      await expect(ensureExtensionOperator(CRED)).resolves.toBeNull();
    }
    expect(execute).not.toHaveBeenCalled();
    expect(dbm.updateLastLogin).not.toHaveBeenCalled();
  });

  test('the first sign-in of an extension creates its operator once: role agent, the PBX name, the extension, an unusable password, listen mode, its identity', async () => {
    mocked(queryOne).mockResolvedValueOnce(null).mockResolvedValue(OPERATOR);
    await expect(ensureExtensionOperator(CRED)).resolves.toEqual(OPERATOR);
    expect(withTransaction).toHaveBeenCalledTimes(1);
    const statements = mocked(execute).mock.calls.map((c) => String(c[0]).replace(/\s+/g, ' '));
    expect(statements[0]).toMatch(/^DELETE i FROM user_identities i LEFT JOIN users u ON u\.id = i\.user_id WHERE i\.provider = \? AND i\.external_id = \? AND u\.id IS NULL$/);
    expect(mocked(execute).mock.calls[0][1]).toEqual([EXTENSION_PROVIDER, EXT]);
    expect(statements[1]).toMatch(/^INSERT INTO users \(username, extension, password_hash, name, role\) VALUES \(\?, \?, \?, \?, \?\)$/);
    expect(mocked(execute).mock.calls[1][1]).toEqual([EXT, EXT, '$2b$12$unusable', 'OPG', 'agent']);
    expect(statements[2]).toMatch(/^INSERT INTO user_identities \(provider, external_id, user_id\) VALUES \(\?, \?, \?\)$/);
    expect(mocked(execute).mock.calls[2][1]).toEqual([EXTENSION_PROVIDER, EXT, '9']);
    expect(statements[3]).toMatch(/^INSERT IGNORE INTO user_monitor_modes \(user_id, mode\) VALUES \(\?, \?\)$/);
    expect(mocked(execute).mock.calls[3][1]).toEqual(['9', 'listen']);
    // Nothing after the create: the row already carries the extension and the PBX name.
    expect(execute).toHaveBeenCalledTimes(4);
    expect(dbm.updateLastLogin).toHaveBeenCalledWith(9);
  });

  test('a user name that is taken gets a suffix; five taken names give up without a write', async () => {
    mocked(queryOne).mockResolvedValueOnce(null).mockResolvedValue({ ...OPERATOR, username: '106-op' });
    mocked(dbm.getUserByUsername).mockImplementation(async (name: string) => (name === EXT ? OPERATOR : null));
    await ensureExtensionOperator(CRED);
    expect(mocked(execute).mock.calls[1][1][0]).toBe('106-op');

    jest.clearAllMocks();
    mocked(dbm.getUserByUsername).mockResolvedValue(OPERATOR);
    mocked(queryOne).mockResolvedValue(null);
    await expect(ensureExtensionOperator(CRED)).resolves.toBeNull();
    expect(dbm.getUserByUsername).toHaveBeenCalledTimes(5);
    expect(withTransaction).not.toHaveBeenCalled();
  });

  test('the operator of an earlier sign-in is kept: its name follows the PBX and it carries its extension', async () => {
    mocked(queryOne).mockResolvedValue({ ...OPERATOR, name: 'Old name', extension: null });
    await expect(ensureExtensionOperator(CRED)).resolves.toMatchObject({ id: 9, extension: EXT, name: 'OPG' });
    expect(withTransaction).not.toHaveBeenCalled();
    expect(hashUserPassword).not.toHaveBeenCalled();
    expect(mocked(execute).mock.calls).toEqual([['UPDATE users SET extension = ?, name = ? WHERE id = ?', [EXT, 'OPG', '9']]]);
    expect(dbm.updateLastLogin).toHaveBeenCalledWith(9);
  });

  test('an operator the administrator switched off stays off', async () => {
    mocked(queryOne).mockResolvedValue({ ...OPERATOR, is_active: 0 });
    await expect(ensureExtensionOperator(CRED)).resolves.toBeNull();
    expect(execute).not.toHaveBeenCalled();
    expect(dbm.updateLastLogin).not.toHaveBeenCalled();
  });

  test('a failed create is reported by a null answer, never by a half-made operator', async () => {
    mocked(execute).mockRejectedValue(new Error('denied'));
    mocked(queryOne).mockResolvedValue(null);
    await expect(ensureExtensionOperator(CRED)).resolves.toBeNull();
  });
});

describe('isExtensionSourced', () => {
  test('true with the identity of the extension source, false without it and when the read fails', async () => {
    mocked(queryOne).mockResolvedValueOnce({ found: 1 });
    expect(await isExtensionSourced(9)).toBe(true);
    expect(mocked(queryOne).mock.calls[0][1]).toEqual([EXTENSION_PROVIDER, '9']);
    mocked(queryOne).mockResolvedValueOnce(null);
    expect(await isExtensionSourced(9)).toBe(false);
    mocked(queryOne).mockRejectedValueOnce(new Error('no such table'));
    expect(await isExtensionSourced(9)).toBe(false);
  });
});
