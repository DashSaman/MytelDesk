/**
 * Browser sidecar (WEBRTC-09): the companion endpoint that gives the browser its own registration
 * on an extension that also serves a desk phone or a mobile app.
 *
 * One PJSIP endpoint cannot carry both a plain RTP/AVP offer (a desk phone: `use_avpf=no`) and a
 * browser's `UDP/TLS/RTP/SAVPF` offer (`use_avpf=yes`), so the Desk leaves the shared endpoint
 * exactly as it is and adds a second one next to it:
 *
 *   [2w]  the endpoint (DTLS, ICE, AVPF, rtcp-mux) with the auth `auth2w` and the AOR `2w`. Its
 *         caller id is the real number, so the callee sees 2.
 *
 * It lives in ONE delimited block the Desk owns inside `/etc/asterisk/pjsip_custom.conf` -- a file
 * Issabel includes and never rewrites, not even on Apply Config -- and is applied with the AMI
 * action `Command: pjsip reload`: the endpoint loads in under a second, without a full Apply
 * Config and without a dial plan reload.
 *
 * Inbound calls to the real number reach it through Asterisk's own database (astdb): Issabel's
 * generated `macro-dial-one` dials what `AMPUSER/<ext>/device` lists (a `&`-separated device list),
 * so the Desk appends its device `2w` there and gives `DEVICE/2w` the four keys the macro reads.
 * A call to 2 then rings the desk phone and the browser together. Issabel rewrites the device
 * list whenever the extension is saved in its panel, so the keys are re-asserted (reads, repaired
 * only on a mismatch) on every config request and in the periodic check.
 *
 * Everything here answers structured outcomes and never builds a notice, and this module never
 * imports the readiness module (the readiness module imports it). The sidecar secret is generated
 * here, stored in the block and handed to the caller -- it is never logged. Nothing runs at import
 * time. Nothing is ever written to the main endpoint's rows or to the PBX tables.
 *
 * Verified live on the target server (Issabel 5, Asterisk 20.12.0) on 2026-12-01.
 */

import { randomInt } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { env } from '../core/config';
import { getLogger } from '../core/logger';
import { ISSABEL_DTLS_CERTIFICATE } from '../db/db-manager';
import { amiAction } from './sip-push';
import type { AmiActionResult, AmiMessage } from './sip-push';

const log = getLogger('services.webrtc_sidecar');

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/** The first line of the block the Desk owns. Nothing outside the two markers is ever changed. */
export const SIDECAR_BEGIN = '; BEGIN MytellDesk browser sidecar (do not edit inside this block)';

/** The last line of the block the Desk owns. */
export const SIDECAR_END = '; END MytellDesk browser sidecar';

/** The dial plan context of a sidecar whose main endpoint has no `context` row. */
export const DEFAULT_CONTEXT = 'from-internal';

/** Length of a generated sidecar secret. */
export const SIDECAR_SECRET_LENGTH = 24;

const DEFAULT_CONF = '/etc/asterisk/pjsip_custom.conf';
const SECRET_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/**
 * The codec list of every sidecar endpoint, in priority order. Narrowband first, the list verified
 * with the endpoint on Asterisk 20.12.0, until the Desk has learned which codecs Asterisk has:
 * services/webrtc-readiness then calls setSidecarCodecs with the wideband-first list
 * (browserCodecList), and the next write gives every sidecar in the block that list.
 */
const SIDECAR_CODECS = 'ulaw,alaw,g722,opus';
let sidecarCodecs = SIDECAR_CODECS;
/**
 * Whether the list is one Asterisk's codecs were known for: false until the Desk says so
 * (setSidecarCodecs), and again while they cannot be read. Nothing then says that the list of a
 * sidecar already in the block is not the right one, so that sidecar keeps its own.
 */
let codecsKnown = false;
/** The comment line in front of every group of the block: `; 2w`. */
const GROUP_HEADING = /^; (\d+)w$/;

/** One sidecar as it stands in the block: everything a later write needs to keep it unchanged. */
export interface SidecarGroup {
  /** The real extension number. */
  extension: string;
  /** The auth password of the companion endpoint. Never logged. */
  secret: string;
  /** The name of the caller id; the number is the extension. */
  calleridName: string;
  context: string;
  mailboxes: string;
  /**
   * The codec list (`allow`) this one group is written with, when it keeps its own: that of an
   * existing sidecar while Asterisk's codecs are unknown (provisionSidecar). Absent, the list
   * every sidecar is written with (sidecarCodecList).
   */
  codecs?: string;
}

/** A parsed configuration file: the foreign parts byte for byte, and the Desk's groups. */
export interface ParsedSidecarConf {
  /** True only when a BEGIN line precedes an END line. */
  hasBlock: boolean;
  /** Everything up to and including the newline in front of the BEGIN line. */
  before: string;
  groups: SidecarGroup[];
  /** Everything from the line after the END line. */
  after: string;
}

/** What a provisioning or a removal came to. `error` never carries the secret. */
export type SidecarOutcome =
  | { ok: true; written: boolean; secret: string }
  | { ok: false; stage: 'write' | 'reload' | 'astdb'; error: string };

/** One group's place in the file text. */
interface GroupSpan {
  extension: string;
  /** Offset of the group's comment line. */
  start: number;
  /** Offset right after the group (the next comment line, or the END line). */
  end: number;
  group: SidecarGroup;
}

/** Where the block and its groups are in a text. */
interface Located {
  hasBlock: boolean;
  /** Offset of the BEGIN line. */
  beginAt: number;
  /** Offset of the END line. */
  endAt: number;
  before: string;
  after: string;
  spans: GroupSpan[];
}

// ---------------------------------------------------------------------------
// Names and secret (pure)
// ---------------------------------------------------------------------------

/** The PJSIP custom configuration file the Desk manages its block in (OPDESK_PJSIP_CUSTOM_CONF). */
export function sidecarConfPath(): string {
  return env('OPDESK_PJSIP_CUSTOM_CONF', '').trim() || DEFAULT_CONF;
}

/** The endpoint and AOR name of the companion endpoint: the digits plus `w`, never an Issabel id. */
export function sidecarName(ext: string): string {
  return `${ext}w`;
}

/** The auth name of the companion endpoint. */
export function sidecarAuthName(ext: string): string {
  return `auth${ext}w`;
}

/** A random sidecar secret: `length` characters drawn from A-Z, a-z and 0-9. */
export function generateSidecarSecret(length = SIDECAR_SECRET_LENGTH): string {
  let out = '';
  for (let i = 0; i < length; i++) out += SECRET_ALPHABET[randomInt(SECRET_ALPHABET.length)];
  return out;
}

/** True for an extension number: digits only. Anything else is refused before any read or write. */
function numeric(extension: string): string | null {
  const ext = String(extension ?? '').trim();
  return /^\d+$/.test(ext) ? ext : null;
}

// ---------------------------------------------------------------------------
// The block: render, parse, upsert, remove (pure)
// ---------------------------------------------------------------------------

/**
 * The caller id name as it may be written: line breaks, carriage returns, the angle brackets and
 * the quotes of the caller id removed, so a display name can never add a key or a section to the
 * file, and can never close its own part of the caller id.
 */
function callerIdText(name: unknown): string {
  return String(name ?? '').replace(/[\r\n<>"]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The caller id line of a companion endpoint, in Asterisk's own order `Name <Number>` -- the order
 * Issabel writes (`device <6002>`): the part inside the angle brackets is the NUMBER. Measured on
 * Asterisk 20.12.0 (2026-12-02): `2 <Operator 2>` reached the callee as
 * `From: "2" <sip:operator2@host>` -- the name as the number and the number as the name.
 */
export function sidecarCallerId(extension: string, name: string): string {
  const text = callerIdText(name);
  return text ? `${text} <${extension}>` : extension;
}

/**
 * The codec list every sidecar endpoint is written with (browserCodecList in
 * services/webrtc-readiness). Only lowercase codec names separated by commas reach the file:
 * anything else keeps the list as it is. `null` says that Asterisk's codecs could not be read:
 * the list stays what it was for a sidecar written new, and a sidecar already in the block keeps
 * its own (provisionSidecar) -- never a narrowband-first list over a wideband-first one.
 */
export function setSidecarCodecs(codecs: readonly string[] | null): void {
  if (codecs === null) {
    codecsKnown = false;
    return;
  }
  const names = codecs.map((codec) => String(codec ?? '').trim().toLowerCase()).filter((codec) => /^[a-z0-9_]+$/.test(codec));
  if (names.length) {
    sidecarCodecs = names.join(',');
    codecsKnown = true;
  }
}

/** The codec list sidecar endpoints are written with now. */
export function sidecarCodecList(): string {
  return sidecarCodecs;
}

/**
 * The group of one sidecar: its comment line, then the endpoint, auth and AOR sections exactly as
 * verified on Asterisk 20 -- twenty keys in the endpoint, in that order -- each section followed
 * by one empty line.
 */
export function renderSidecarGroup(group: SidecarGroup): string {
  const ext = group.extension;
  const lines = [
    `; ${sidecarName(ext)}`,
    `[${sidecarName(ext)}]`,
    'type=endpoint',
    `context=${group.context}`,
    'disallow=all',
    `allow=${group.codecs || sidecarCodecs}`,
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
    `dtls_cert_file=${ISSABEL_DTLS_CERTIFICATE}`,
    `dtls_private_key=${ISSABEL_DTLS_CERTIFICATE}`,
    `callerid=${sidecarCallerId(ext, group.calleridName)}`,
    `mailboxes=${group.mailboxes}`,
    `auth=${sidecarAuthName(ext)}`,
    `aors=${sidecarName(ext)}`,
    '',
    `[${sidecarAuthName(ext)}]`,
    'type=auth',
    'auth_type=userpass',
    `username=${sidecarName(ext)}`,
    `password=${group.secret}`,
    '',
    `[${sidecarName(ext)}]`,
    'type=aor',
    'max_contacts=1',
    'remove_existing=yes',
    'qualify_frequency=0',
    '',
  ];
  return lines.join('\n') + '\n';
}

/** The sections of one group's text: section name -> {key: value}. First value of a key wins. */
function parseSections(body: string): Map<string, Record<string, string>> {
  const sections = new Map<string, Record<string, string>>();
  let current: Record<string, string> | null = null;
  for (const raw of body.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const section = /^\[([^\]]*)\]$/.exec(line.trim());
    if (section) {
      const name = section[1].trim();
      if (!sections.has(name)) sections.set(name, {});
      current = sections.get(name) as Record<string, string>;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1 || !current) continue;
    const text = line.trim();
    if (text.startsWith(';') || text.startsWith('#')) continue;
    const key = line.slice(0, eq).trim();
    if (!key || key in current) continue;
    current[key] = line.slice(eq + 1).trim();
  }
  return sections;
}

/**
 * The caller id name of a `callerid` value in Asterisk's order `Name <Number>`: the text in front
 * of the angle brackets, without quotes. A value without brackets names a number only. A block
 * written by an earlier build in the other order (`2 <Operator 2>`) reads as the name `2`, which
 * the next provisioning replaces with the Desk user's display name.
 */
function callerIdName(callerid: string | undefined): string {
  if (!callerid) return '';
  const open = callerid.indexOf('<');
  // A value without brackets is a number alone (Asterisk reads a bare value as the number).
  if (open === -1) return '';
  let name = callerid.slice(0, open).trim();
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).trim();
  return callerIdText(name);
}

/** Read one group's text by its section names. What is missing reads as an empty string. */
function parseGroup(extension: string, body: string): SidecarGroup {
  const sections = parseSections(body);
  const endpoint = sections.get(sidecarName(extension)) ?? {};
  const auth = sections.get(sidecarAuthName(extension)) ?? {};
  return {
    extension,
    secret: auth.password ?? '',
    calleridName: callerIdName(endpoint.callerid),
    context: endpoint.context ?? '',
    mailboxes: endpoint.mailboxes ?? '',
  };
}

/** The codec list (`allow`) of a sidecar's endpoint as its group's text has it; undefined without the line. */
function groupCodecs(extension: string, body: string): string | undefined {
  return parseSections(body).get(sidecarName(extension))?.allow;
}

/**
 * Where the block and its groups are. The block is the stretch from a BEGIN line to the first END
 * line after it (the BEGIN line closest in front of that END line, so a stray BEGIN somewhere
 * else is foreign content and stays where it is); without such a pair there is no block.
 */
function locate(text: string): Located {
  const lines = text.split('\n');
  const bare = lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const none: Located = { hasBlock: false, beginAt: -1, endAt: -1, before: text, after: '', spans: [] };

  let endLine = -1;
  for (let i = 0; i < bare.length; i++) {
    if (bare[i] === SIDECAR_END) {
      endLine = i;
      break;
    }
  }
  if (endLine === -1) return none;
  let beginLine = -1;
  for (let i = endLine - 1; i >= 0; i--) {
    if (bare[i] === SIDECAR_BEGIN) {
      beginLine = i;
      break;
    }
  }
  if (beginLine === -1) return none;

  // Offset of every line in the text.
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }

  const spans: GroupSpan[] = [];
  let open: { extension: string; start: number } | null = null;
  const close = (end: number): void => {
    if (!open) return;
    spans.push({ extension: open.extension, start: open.start, end, group: parseGroup(open.extension, text.slice(open.start, end)) });
    open = null;
  };
  for (let i = beginLine + 1; i < endLine; i++) {
    const heading = GROUP_HEADING.exec(bare[i]);
    if (!heading) continue;
    close(starts[i]);
    open = { extension: heading[1], start: starts[i] };
  }
  close(starts[endLine]);

  return {
    hasBlock: true,
    beginAt: starts[beginLine],
    endAt: starts[endLine],
    before: text.slice(0, starts[beginLine]),
    after: text.slice(starts[endLine] + lines[endLine].length + 1),
    spans,
  };
}

/**
 * Read the block of a configuration text. `hasBlock` is true only when a line equal to
 * SIDECAR_BEGIN precedes a line equal to SIDECAR_END; a BEGIN line without an END line is no
 * block. `before` is everything up to and including the newline in front of the BEGIN line and
 * `after` everything from the line after END; the groups are the stretches between the `; {ext}w`
 * comment lines. Nothing is normalised: the foreign parts come back byte for byte.
 */
export function parseSidecarConf(text: string): ParsedSidecarConf {
  const loc = locate(text);
  return { hasBlock: loc.hasBlock, before: loc.before, groups: loc.spans.map((s) => s.group), after: loc.after };
}

/**
 * The text with the group of `group.extension` replaced by the rendered group, or -- when the
 * block has none -- with the rendered group inserted in front of the END line. Without a block,
 * one is appended at the end: one blank line, the BEGIN line, the group, the END line and a final
 * newline. Every other group and both foreign parts stay as they were. When nothing changes the
 * answer is the input string itself.
 */
export function upsertSidecarConf(text: string, group: SidecarGroup): string {
  const loc = locate(text);
  const rendered = renderSidecarGroup(group);
  let out: string;
  if (!loc.hasBlock) {
    const lead = text === '' ? '' : text.endsWith('\n') ? '\n' : '\n\n';
    out = `${text}${lead}${SIDECAR_BEGIN}\n${rendered}${SIDECAR_END}\n`;
  } else {
    const span = loc.spans.find((s) => s.extension === group.extension);
    out = span ? text.slice(0, span.start) + rendered + text.slice(span.end) : text.slice(0, loc.endAt) + rendered + text.slice(loc.endAt);
  }
  return out === text ? text : out;
}

/**
 * The text without the group of `extension`. While another group remains, the block stays; when
 * no group is left the whole block goes, and with it the blank line in front of it. A text
 * without that group is answered unchanged.
 */
export function removeSidecarConf(text: string, extension: string): string {
  const loc = locate(text);
  if (!loc.hasBlock) return text;
  const span = loc.spans.find((s) => s.extension === String(extension ?? '').trim());
  if (!span) return text;
  if (loc.spans.length > 1) return text.slice(0, span.start) + text.slice(span.end);
  const before = loc.before.endsWith('\n\n') ? loc.before.slice(0, -1) : loc.before;
  return before + loc.after;
}

// ---------------------------------------------------------------------------
// astdb device lists (pure)
// ---------------------------------------------------------------------------

/** The devices of an astdb device list: split on `&`, trimmed, without the empty ones. */
function deviceItems(value: string | null | undefined): string[] {
  return String(value ?? '')
    .split('&')
    .map((device) => device.trim())
    .filter(Boolean);
}

/**
 * The extension's device list with the sidecar in it. Issabel keeps `AMPUSER/<ext>/device` as a
 * `&`-separated list; this only ever appends the Desk's own device. A missing or empty value
 * answers `{ext}&{ext}w`; a list that already carries `{ext}w` is answered unchanged.
 */
export function deviceListWithSidecar(value: string | null | undefined, ext: string): string {
  const items = deviceItems(value);
  const sidecar = sidecarName(ext);
  if (items.length === 0) return `${ext}&${sidecar}`;
  if (items.includes(sidecar)) return items.join('&');
  return [...items, sidecar].join('&');
}

/**
 * The device list without the sidecar. An empty result answers `{ext}`, so the extension's own
 * device is never lost.
 */
export function deviceListWithoutSidecar(value: string | null | undefined, ext: string): string {
  const items = deviceItems(value).filter((device) => device !== sidecarName(ext));
  return items.length ? items.join('&') : String(ext ?? '');
}

// ---------------------------------------------------------------------------
// The file
// ---------------------------------------------------------------------------

/** The last read failure that was logged: a persistent one is reported once, not per request. */
let reportedReadError = '';

/**
 * The file text. A missing file reads as an empty text. A file that exists but cannot be read
 * reads as an empty text WITH `error` set, so no caller ever mistakes "unreadable" for "empty"
 * and replaces a file it has not seen.
 */
async function readConfText(): Promise<{ text: string; error: NodeJS.ErrnoException | null }> {
  const target = sidecarConfPath();
  try {
    return { text: await fs.promises.readFile(target, 'utf8'), error: null };
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return { text: '', error: null };
    if (reportedReadError !== err.message) {
      reportedReadError = err.message;
      log.warning('sidecar config %s cannot be read: %s', target, err.message);
    }
    return { text: '', error: err };
  }
}

/** The parsed configuration file; a missing file parses as no block and no groups. */
export async function readSidecarConf(): Promise<ParsedSidecarConf> {
  return parseSidecarConf((await readConfText()).text);
}

/** Every sidecar the block holds. */
export async function listSidecars(): Promise<SidecarGroup[]> {
  return (await readSidecarConf()).groups;
}

/**
 * Replace the configuration file with `text`, atomically: a temporary file in the SAME directory
 * (dot-prefixed, the process id, a random tail; opened exclusively with mode 0640) is written,
 * fsynced, given the target's mode and -- on a POSIX host -- its owner (a new file keeps 0640 and
 * the running account), closed and renamed over the target; then, on a non-Windows host, the
 * directory is fsynced. Asterisk and Issabel therefore never see a half-written file. Any failure
 * removes the temporary file, logs one error line and answers false: the old file is then exactly
 * as it was.
 */
export async function writeSidecarConf(text: string): Promise<boolean> {
  const target = sidecarConfPath();
  const dir = path.dirname(target);
  let tmp: string | null = null;
  try {
    let mode = 0o640;
    let uid: number | undefined;
    let gid: number | undefined;
    try {
      const st = await fs.promises.stat(target);
      mode = st.mode & 0o7777;
      if (process.platform !== 'win32') {
        uid = st.uid;
        gid = st.gid;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomInt(0, 1_000_000_000).toString(36)}.tmp`);
    const handle = await fs.promises.open(tmp, 'wx', 0o640);
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
      await handle.chmod(mode);
      // Only a file of another account needs a chown; the Desk normally runs as that account.
      if (uid !== undefined && gid !== undefined && (process.getuid?.() !== uid || process.getgid?.() !== gid)) {
        await handle.chown(uid, gid);
      }
    } finally {
      await handle.close();
    }
    await fs.promises.rename(tmp, target);
    tmp = null;
    if (process.platform !== 'win32') {
      try {
        const directory = await fs.promises.open(dir, 'r');
        try {
          await directory.sync();
        } finally {
          await directory.close();
        }
      } catch {
        // A directory that cannot be fsynced does not undo a rename that succeeded.
      }
    }
    return true;
  } catch (e) {
    if (tmp !== null) {
      try {
        await fs.promises.unlink(tmp);
      } catch {
        // Nothing to remove (the temporary file was never created), or already gone.
      }
    }
    log.error('sidecar config write failed (%s): %s', target, e);
    return false;
  }
}

// ---------------------------------------------------------------------------
// AMI: the reload and the astdb keys
// ---------------------------------------------------------------------------

/** True when an action answered `Response: Success`. */
function succeeded(res: AmiActionResult | null): boolean {
  return res !== null && res.response !== null && res.response.Response === 'Success';
}

/** Why an action did not succeed: AMI's own message, or that it answered nothing. */
function failureText(res: AmiActionResult | null): string {
  if (res === null || res.response === null) return 'AMI did not answer';
  return String(res.response.Message ?? 'no response');
}

interface DbValue {
  /** The stored value; null for an absent key. */
  value: string | null;
  /** Set when the read itself failed, which is not the same as an absent key. */
  error: string | null;
}

/**
 * One astdb key over AMI `DBGet`. Asterisk answers a missing key with `Response: Error`, which
 * reads as an absent key; an action that answers nothing fails the read.
 */
async function dbGet(family: string, key: string): Promise<DbValue> {
  const res = await amiAction('DBGet', { Family: family, Key: key });
  if (res === null || res.response === null) return { value: null, error: 'AMI did not answer' };
  const response: AmiMessage = res.response;
  if (response.Response === 'Error') return { value: null, error: null };
  if (response.Response !== 'Success') return { value: null, error: failureText(res) };
  const event = res.events.find((ev) => ev.Event === 'DBGetResponse');
  if (!event || event.Val === undefined) return { value: null, error: 'AMI did not answer' };
  return { value: Array.isArray(event.Val) ? event.Val.join('\n') : String(event.Val), error: null };
}

/** The four astdb keys Issabel's `macro-dial-one` reads for a device: key -> value. */
function sidecarDeviceKeys(ext: string): Array<[string, string]> {
  return [
    [`${sidecarName(ext)}/dial`, `PJSIP/${sidecarName(ext)}`],
    [`${sidecarName(ext)}/user`, ext],
    [`${sidecarName(ext)}/type`, 'fixed'],
    [`${sidecarName(ext)}/default_user`, ext],
  ];
}

/**
 * Apply the PJSIP configuration with the AMI action `Command: pjsip reload` on the gateway's
 * connection. Ok when AMI answers Success; otherwise the error is AMI's message, or that it
 * answered nothing. Whether Asterisk then really has the endpoint is a separate question, answered
 * by the live state (liveEndpointDetail).
 */
export async function pjsipReload(): Promise<{ ok: boolean; error: string | null }> {
  const res = await amiAction('Command', { Command: 'pjsip reload' }, 15);
  return succeeded(res) ? { ok: true, error: null } : { ok: false, error: failureText(res) };
}

/**
 * Make Asterisk's database route calls to `ext` to the sidecar too -- the recipe verified live:
 *
 *   AMPUSER/<ext>/device            the extension's device list, with `<ext>w` appended
 *   DEVICE/<ext>w/dial              PJSIP/<ext>w
 *   DEVICE/<ext>w/user              <ext>
 *   DEVICE/<ext>w/type              fixed
 *   DEVICE/<ext>w/default_user      <ext>
 *
 * Every key is read first and written only when it differs or is absent, so a steady state costs
 * five reads and no write. `repaired` counts the writes. One action that fails or answers nothing
 * fails the whole call, whatever was already written: the caller reports the failure.
 */
export async function assertSidecarAstdb(ext: string): Promise<{ ok: true; repaired: number } | { ok: false; error: string }> {
  let repaired = 0;

  // 1. The extension's own device list carries the sidecar.
  const deviceKey = `${ext}/device`;
  const devices = await dbGet('AMPUSER', deviceKey);
  if (devices.error) return { ok: false, error: devices.error };
  const wanted = deviceListWithSidecar(devices.value, ext);
  if (devices.value !== wanted) {
    const put = await amiAction('DBPut', { Family: 'AMPUSER', Key: deviceKey, Val: wanted });
    if (!succeeded(put)) return { ok: false, error: failureText(put) };
    repaired += 1;
  }

  // 2. The sidecar's device keys.
  for (const [key, value] of sidecarDeviceKeys(ext)) {
    const got = await dbGet('DEVICE', key);
    if (got.error) return { ok: false, error: got.error };
    if (got.value === value) continue;
    const put = await amiAction('DBPut', { Family: 'DEVICE', Key: key, Val: value });
    if (!succeeded(put)) return { ok: false, error: failureText(put) };
    repaired += 1;
  }
  return { ok: true, repaired };
}

/**
 * Undo the inbound routing of a sidecar, with the reason when a step did not succeed:
 * `DBDelTree` of `DEVICE/<ext>w` (which must answer Success), then `AMPUSER/<ext>/device`
 * without `<ext>w` -- put back only when the list carries it; an absent key, or one without the
 * sidecar, needs no restore.
 */
async function releaseAstdb(ext: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const del = await amiAction('DBDelTree', { Family: 'DEVICE', Key: sidecarName(ext) });
  if (!succeeded(del)) return { ok: false, error: failureText(del) };
  const devices = await dbGet('AMPUSER', `${ext}/device`);
  if (devices.error) return { ok: false, error: devices.error };
  if (devices.value === null || !deviceItems(devices.value).includes(sidecarName(ext))) return { ok: true };
  const put = await amiAction('DBPut', { Family: 'AMPUSER', Key: `${ext}/device`, Val: deviceListWithoutSidecar(devices.value, ext) });
  return succeeded(put) ? { ok: true } : { ok: false, error: failureText(put) };
}

/**
 * Undo the inbound routing of a sidecar: true when every step succeeded. The steps and their
 * conditions are those of releaseAstdb, which also carries the reason of a failure.
 */
export async function releaseSidecarAstdb(ext: string): Promise<boolean> {
  return (await releaseAstdb(ext)).ok;
}

// ---------------------------------------------------------------------------
// Provision and remove
// ---------------------------------------------------------------------------

/** The tail of the queue of this process's sidecar operations; the next one waits for it. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * Run `task` alone among the sidecar operations of this process. Each of them reads the block,
 * changes its own group and writes the block back: run at the same time, two would each start
 * from the file as it was, and the later write would silently drop the other's group. The
 * atomic rename protects Asterisk from a half-written file; this protects the groups from each
 * other. A task that fails never blocks the ones behind it.
 */
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * The text of the file, or a refused write: a file that exists but cannot be read is never
 * replaced, because its foreign content could not be preserved.
 */
async function loadConf(): Promise<{ text: string; refused: SidecarOutcome | null }> {
  const { text, error } = await readConfText();
  if (error === null) return { text, refused: null };
  const target = sidecarConfPath();
  log.error('sidecar config %s was not changed: it cannot be read (%s)', target, error.message);
  return { text: '', refused: { ok: false, stage: 'write', error: `cannot read ${target}` } };
}

/**
 * Create or refresh the sidecar of `ext`, in this order:
 *
 *   1. the group goes into the block (an existing group keeps its secret, its caller id name
 *      when the display name is empty, and its codec list while Asterisk's codecs are unknown);
 *      an unchanged file is not written;
 *   2. after a write, `pjsip reload` (a failure is stage `reload`);
 *   3. the astdb keys are asserted, written or not (a failure is stage `astdb`).
 *
 * `context` and `mailboxes` are copied from the main endpoint's rows where present; the defaults
 * are `from-internal` and `{ext}@device`. A failed write is the FreePBX case of a file the Desk
 * may not change, and is reported as such, never as success. Nothing here logs the secret.
 * An extension that is not purely numeric is refused before any read.
 */
export async function provisionSidecar(
  extension: string,
  opts: { displayName: string; context: string | null; mailboxes: string | null },
): Promise<SidecarOutcome> {
  const ext = numeric(extension);
  if (ext === null) return { ok: false, stage: 'write', error: 'extension must be numeric' };
  return oneAtATime(() => provisionSidecarAlone(ext, opts));
}

/** provisionSidecar's steps, run alone (oneAtATime) with an extension that is known to be numeric. */
async function provisionSidecarAlone(ext: string, opts: { displayName: string; context: string | null; mailboxes: string | null }): Promise<SidecarOutcome> {
  const target = sidecarConfPath();

  const { text, refused } = await loadConf();
  if (refused) return refused;
  const span = locate(text).spans.find((s) => s.extension === ext);
  const existing = span?.group;
  const group: SidecarGroup = {
    extension: ext,
    // An existing secret is kept, so the browsers already registered stay registered.
    secret: existing && existing.secret ? existing.secret : generateSidecarSecret(),
    calleridName: callerIdText(opts.displayName) || (existing ? existing.calleridName : ''),
    // While Asterisk's codecs are unknown (setSidecarCodecs) an existing sidecar keeps the list
    // it has: nothing was read that says another order is the right one, and a narrowband-first
    // list must not go over a wideband-first one. Without the line, the list of the others.
    codecs: span && !codecsKnown ? groupCodecs(ext, text.slice(span.start, span.end)) : undefined,
    context: opts.context || DEFAULT_CONTEXT,
    mailboxes: opts.mailboxes || `${ext}@device`,
  };

  const next = upsertSidecarConf(text, group);
  let written = false;
  if (next !== text) {
    if (!(await writeSidecarConf(next))) {
      log.error('sidecar %sw was not written into %s', ext, target);
      return { ok: false, stage: 'write', error: `cannot write ${target}` };
    }
    written = true;
    log.info('sidecar %sw written into %s', ext, target);
    const reload = await pjsipReload();
    if (!reload.ok) {
      log.error('sidecar %sw was written, but PJSIP was not reloaded: %s', ext, reload.error);
      return { ok: false, stage: 'reload', error: reload.error ?? 'no response' };
    }
    log.info('PJSIP reloaded for sidecar %sw', ext);
  }

  const astdb = await assertSidecarAstdb(ext);
  if (!astdb.ok) {
    log.error('sidecar %sw: the astdb keys for incoming calls could not be asserted: %s', ext, astdb.error);
    return { ok: false, stage: 'astdb', error: astdb.error };
  }
  return { ok: true, written, secret: group.secret };
}

/**
 * Remove the sidecar of `ext` completely, and idempotently: the group goes out of the block and
 * the file is written (a failure is stage `write`), PJSIP is reloaded only when something was
 * written (a failure is stage `reload`), then the astdb keys are released (a failure is stage
 * `astdb`). A sidecar that is already gone from the file still has its astdb keys released.
 * An extension that is not purely numeric is refused before any read.
 */
export async function removeSidecar(extension: string): Promise<SidecarOutcome> {
  const ext = numeric(extension);
  if (ext === null) return { ok: false, stage: 'write', error: 'extension must be numeric' };
  return oneAtATime(() => removeSidecarAlone(ext));
}

/** removeSidecar's steps, run alone (oneAtATime) with an extension that is known to be numeric. */
async function removeSidecarAlone(ext: string): Promise<SidecarOutcome> {
  const target = sidecarConfPath();

  const { text, refused } = await loadConf();
  if (refused) return refused;
  const next = removeSidecarConf(text, ext);
  let written = false;
  if (next !== text) {
    if (!(await writeSidecarConf(next))) {
      log.error('sidecar %sw was not removed from %s', ext, target);
      return { ok: false, stage: 'write', error: `cannot write ${target}` };
    }
    written = true;
    log.info('sidecar %sw removed from %s', ext, target);
    const reload = await pjsipReload();
    if (!reload.ok) {
      log.error('sidecar %sw was removed, but PJSIP was not reloaded: %s', ext, reload.error);
      return { ok: false, stage: 'reload', error: reload.error ?? 'no response' };
    }
    log.info('PJSIP reloaded after removing sidecar %sw', ext);
  }

  const released = await releaseAstdb(ext);
  if (!released.ok) {
    log.error('sidecar %sw: the astdb keys of the sidecar could not be released: %s', ext, released.error);
    return { ok: false, stage: 'astdb', error: released.error };
  }
  return { ok: true, written, secret: '' };
}
