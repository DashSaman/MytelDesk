/**
 * Sign-in with the extension's own SIP secret (MytelDesk 1.3.0).
 *
 * An Issabel extension has one password the person already knows: the secret its phones
 * register with (asterisk.sip, keyword `secret`). This source lets that pair open the desk of
 * the extension's operator, so nobody has to create an account by hand for each extension.
 *
 *   * verifyExtensionSecret reads the secret through the PBX connection, read-only, and compares
 *     in constant time. Only an extension the PBX has answers; the answer never says which
 *     half was wrong.
 *   * ensureExtensionOperator maps the extension to a desk user: an operator (role agent) the
 *     administrator already bound to it, else a user under the identity provider
 *     'issabel-extension' that is created once and kept. An account with a wider role keeps its
 *     own password: the secret never opens a supervisor's or an administrator's desk.
 *   * An auto-provisioned operator has an unusable desk password and a name that follows the
 *     PBX. The administrator switches such an operator off by deactivating it; deleting it only
 *     lets the person sign in again, since every extension may.
 *   * The SIP secret belongs to the PBX, not to the desk: nothing here ever writes it, and a
 *     desk-side change to an auto-provisioned operator never rotates it
 *     (api/routes/users.controller).
 *
 * EXTENSION_SIGNIN (setting, the environment variable of the same name as fallback) switches
 * the source off when it is false, 0 or no. Anything else, including unset, keeps it on.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { getLogger } from './logger';
import { env } from './config';
import { execute, queryOne, withTransaction } from '../db/pool';
import { hashUserPassword } from '../db/manager/users';
import * as dbm from '../db/db-manager';

const log = getLogger('core.extension_auth');

export const EXTENSION_AUTH_SOURCE = 'extension';
export const EXTENSION_PROVIDER = 'issabel-extension';

/** The roles the SIP secret of an extension may open: the desk of an operator. */
const SIGNIN_ROLES: readonly string[] = ['agent'];

const DUMMY = Buffer.alloc(32);

/** True for an Issabel extension number: digits only. */
export function extensionShaped(login: unknown): boolean {
  return /^\d{1,12}$/.test(String(login ?? '').trim());
}

/** True when sign-in with the extension's SIP secret is switched off (EXTENSION_SIGNIN). */
export async function extensionSignInDisabled(): Promise<boolean> {
  const raw = (await dbm.getSetting('EXTENSION_SIGNIN', env('EXTENSION_SIGNIN', ''))) ?? '';
  return ['false', '0', 'no'].includes(String(raw).trim().toLowerCase());
}

/**
 * Two secrets equal, in time that does not depend on where they differ. An empty one is never
 * equal to anything; a dummy comparison keeps the empty and the wrong-length cases busy too.
 */
export function sameSecretConstantTime(a: unknown, b: unknown): boolean {
  const ab = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ab.length === 0 || bb.length === 0 || ab.length !== bb.length) {
    timingSafeEqual(DUMMY, DUMMY);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

/** A user row as this module reads it (never a password hash). */
export interface ExtensionOperator {
  id: number;
  username: string;
  name: string | null;
  role: string;
  extension: string | null;
  is_active: number;
}

export interface ExtensionCredential {
  extension: string;
  /** The display name of the extension in the PBX, or null. */
  name: string | null;
}

/**
 * Is this login an extension of the PBX, and is this password its SIP secret? Returns the
 * extension and its PBX display name, or null for anything else: not an extension number, an
 * extension the PBX does not have, a PBX database that could not be read, a missing secret or
 * a different one.
 */
export async function verifyExtensionSecret(login: unknown, password: unknown): Promise<ExtensionCredential | null> {
  const ext = String(login ?? '').trim();
  if (!ext || !password || !extensionShaped(ext)) return null;
  // null (unreadable) fails closed like false: the secret could not have been read either.
  if (!(await dbm.extensionExistsInPbx(ext))) return null;
  const secret = await dbm.getExtensionSecretFromDb(ext);
  if (!secret || !sameSecretConstantTime(secret, password)) return null;
  const names = await dbm.getExtensionNamesFromDb();
  const name = names ? String(names[ext] ?? '').trim() : '';
  return { extension: ext, name: name || null };
}

/** The desk user behind an identity, or null. */
async function identityUser(provider: string, externalId: string): Promise<ExtensionOperator | null> {
  const selectIdentityUser =
    'SELECT u.id, u.username, u.name, u.role, u.extension, u.is_active FROM users u '
    + 'JOIN user_identities i ON i.user_id = u.id WHERE i.provider = ? AND i.external_id = ?';
  const row = await queryOne(selectIdentityUser, [provider, externalId]);
  return (row as unknown as ExtensionOperator) ?? null;
}

/** True when the desk user signs in with its extension's SIP secret (the provider's identity). */
export async function isExtensionSourced(userId: number): Promise<boolean> {
  try {
    const row = await queryOne('SELECT 1 AS found FROM user_identities WHERE provider = ? AND user_id = ? LIMIT 1', [
      EXTENSION_PROVIDER,
      String(userId),
    ]);
    return row !== null;
  } catch (e) {
    log.debug('Could not read the identities of user %s: %s', userId, e);
    return false;
  }
}

/** A user name nobody has: the extension number, else the number with a suffix. */
async function freeUsername(ext: string): Promise<string | null> {
  for (const candidate of [ext, `${ext}-op`, `${ext}-op2`, `${ext}-op3`, `${ext}-op4`]) {
    if (!(await dbm.getUserByUsername(candidate))) return candidate;
  }
  return null;
}

function truthy(value: unknown): boolean {
  // A NULL column reads as inactive, like Python's falsy None (db/manager/users.ts).
  return value !== null && value !== undefined && !!Number(value);
}

/**
 * The desk user that signs in with this extension's SIP secret, created on the first sign-in
 * when there is none:
 *
 *   1. an active operator (role agent) the administrator already bound to the extension, as it
 *      is; an account with a wider role is refused here, so the secret never opens it;
 *   2. else the user under the identity 'issabel-extension' / the extension, created once
 *      (role agent, an unusable desk password, the PBX's display name, monitor mode listen)
 *      and kept: its name follows the PBX, and desk-side suspension is honored.
 *
 * Stamps last_login_at. null when the person gets no desk.
 */
export async function ensureExtensionOperator(cred: ExtensionCredential): Promise<ExtensionOperator | null> {
  const ext = cred.extension;

  const bound = await dbm.getUserByExtension(ext);
  if (bound) {
    if (!truthy(bound.is_active) || !SIGNIN_ROLES.includes(String(bound.role))) return null;
    await dbm.updateLastLogin(bound.id);
    return {
      id: Number(bound.id),
      username: bound.username,
      name: bound.name ?? null,
      role: bound.role,
      extension: bound.extension ?? null,
      is_active: 1,
    };
  }

  let user = await identityUser(EXTENSION_PROVIDER, ext);
  if (!user) {
    const username = await freeUsername(ext);
    if (!username) {
      log.error('Sign-in with the SIP secret of extension %s: no free user name', ext);
      return null;
    }
    const unusableHash = await hashUserPassword(randomBytes(48).toString('hex'));
    try {
      await withTransaction(async (conn) => {
        // The identity of a user that was deleted must not keep its person from signing in.
        const staleIdentity =
          'DELETE i FROM user_identities i LEFT JOIN users u ON u.id = i.user_id WHERE i.provider = ? AND i.external_id = ? AND u.id IS NULL';
        await execute(staleIdentity, [EXTENSION_PROVIDER, ext], conn);
        const res = await execute(
          'INSERT INTO users (username, extension, password_hash, name, role) VALUES (?, ?, ?, ?, ?)',
          [username, ext, unusableHash, cred.name ?? ext, 'agent'],
          conn,
        );
        const userId = Number(res.insertId);
        if (!userId) throw new Error('operator insert produced no id');
        await execute('INSERT INTO user_identities (provider, external_id, user_id) VALUES (?, ?, ?)', [
          EXTENSION_PROVIDER,
          ext,
          String(userId),
        ], conn);
        await execute('INSERT IGNORE INTO user_monitor_modes (user_id, mode) VALUES (?, ?)', [String(userId), 'listen'], conn);
      });
      log.info('Operator of extension %s created at its first sign-in', ext);
    } catch (e) {
      // A concurrent first sign-in, or a transient error: fall through to the re-select.
      log.warning('Operator of extension %s: create raced: %s', ext, e);
    }
    user = await identityUser(EXTENSION_PROVIDER, ext);
  }
  if (!user) return null;
  if (!truthy(user.is_active)) return null;
  // The identity is the extension: the row carries it, and the name follows the PBX.
  const name = cred.name ?? ext;
  if ((user.extension ?? null) !== ext || (user.name ?? null) !== name) {
    await execute('UPDATE users SET extension = ?, name = ? WHERE id = ?', [ext, name, String(user.id)]);
    user.extension = ext;
    user.name = name;
  }
  await dbm.updateLastLogin(user.id);
  return user;
}
