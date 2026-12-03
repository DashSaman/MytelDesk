/**
 * WebRTC readiness: can the extension Asterisk loaded carry the browser's secure media, and
 * if not, may the Desk fix it?
 *
 * A browser always offers `UDP/TLS/RTP/SAVPF` (DTLS-SRTP, ICE, rtcp-mux). A stock Issabel or
 * FreePBX endpoint is a plain profile (`media_encryption=no`, `ice_support=no`,
 * `use_avpf=no`, `rtcp_mux=no`, no DTLS certificate), so every call fails with `488 Not
 * Acceptable Here` and nothing tells the user why. This module answers `GET
 * /api/webrtc/config` with the truth and repairs what is safe to repair:
 *
 *   * Readiness comes from Asterisk's LIVE endpoint (AMI PJSIPShowEndpoint); the PBX database
 *     profile is only the fallback when AMI cannot answer. Rows show intent, AMI shows what
 *     Asterisk loaded.
 *   * Ready means an endpoint a browser can actually use, so the endpoint's transport is
 *     judged next to its media (transportUsable). The browser registers over a WebSocket: an
 *     endpoint pinned to one of Issabel's other transports (transport-udp, -tcp, -tls) keeps
 *     that registration but cannot be sent a single request, so every inbound call fails with
 *     CONGESTION while the outbound direction works (measured on Issabel 5 / Asterisk 20.12.0,
 *     2026-12-02). The protocols come from Issabel's transports file; a transport nobody read
 *     a protocol for is not judged, and an instance that cannot read the file answers as before.
 *   * Automatic provisioning runs only for an extension whose registered contacts are all
 *     WebSocket contacts (or that has none): `media_encryption=dtls` would break a desk phone
 *     or mobile app sharing the number. The same rule repairs an endpoint that was made
 *     WebRTC-ready first (a tier-1 run, or the Issabel panel's own WebRTC option) and is
 *     shared afterwards, whatever else keeps the browser from using it (its transport, say):
 *     what breaks the desk phone is the DTLS media. Its plain profile is written back, and
 *     the browser is given the sidecar -- on a config request, and without any browser through
 *     the shared-extension guard (services/webrtc-shared-guard).
 *   * An extension that is also registered from a desk phone or a mobile app gets the browser
 *     sidecar instead (services/webrtc-sidecar): a companion endpoint next to the shared one,
 *     which is never written, on the same number.
 *   * Provisioning is a strict verified write (db-manager writeExtensionWebrtc), one apply
 *     (dialplan reloadAsteriskSipDetail) and a live re-check. Nothing is reported as success
 *     that was not observed.
 *   * A failed or not-yet-live attempt is remembered for PROVISION_RETRY_SECONDS: the Issabel
 *     apply regenerates the whole PBX configuration and must not run on every page load.
 *
 * Nothing here imports the controller; the controller imports this module.
 */

import * as fs from 'fs';
import { auditDetailText, redactAuditDetail } from '../core/audit';
import { env } from '../core/config';
import { getLogger } from '../core/logger';
import { monotonic } from '../core/py';
import { shadowMode } from '../core/shadow';
import * as dbm from '../db/db-manager';
import { pbxApplyCommand, reloadAsteriskSipDetail } from './dialplan';
import { amiAction, endpointContacts, liveEndpointDetail } from './sip-push';
import type { AmiActionResult, EndpointContact } from './sip-push';
import { listSidecars, pjsipReload, provisionSidecar, removeSidecar, setSidecarCodecs, sidecarName } from './webrtc-sidecar';

const log = getLogger('services.webrtc_readiness');

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * What became of the extension's WebRTC capability in this answer.
 *   none            the user has no extension
 *   ready           already capable
 *   provisioned     changed and verified live in this request
 *   pending_apply   changed in the database, Asterisk does not show it yet
 *   blocked         not changed on purpose (no SIP account, shadow mode)
 *   failed          a write or the apply failed
 *   disabled        automatic provisioning is switched off
 *   unknown         readiness or the registered devices could not be determined
 *   sidecar         the browser uses the companion endpoint of an extension that is shared with
 *                   a desk phone or a mobile app (services/webrtc-sidecar)
 */
export type WebrtcProvisioning =
  | 'none'
  | 'ready'
  | 'provisioned'
  | 'pending_apply'
  | 'blocked'
  | 'failed'
  | 'disabled'
  | 'unknown'
  | 'sidecar';

/** Where the readiness answer came from: Asterisk's live endpoint, the PBX database, or nothing. */
export type ReadinessSource = 'live' | 'database' | 'none';

/** A short, stable-coded explanation for the UI (it translates by code) and the administrator. */
export interface WebrtcNotice {
  code: string;
  /** A short English sentence for administrators. */
  message: string;
  /** The sanitized error behind a failure; never a stack trace or an SQL statement. */
  detail?: string;
}

/** The endpoint facts readiness is judged on, from live state or from the database profile. */
export interface EndpointFacts {
  media_encryption: string;
  ice: boolean;
  avpf: boolean;
  rtcp_mux: boolean;
  certificate: boolean;
  codecs: string[];
  /**
   * The endpoint's `transport` option, trimmed: empty when it names none, and Asterisk then
   * follows each contact's own transport.
   */
  transport: string;
}

/** What is registered on the extension: browsers only, mixed with other devices, or unknown. */
export type ContactClass = 'browser-only' | 'mixed' | 'unknown';

/** One strict write plus one apply: done, or failed at a named stage with the error text. */
export type ProvisionOutcome =
  | { ok: true }
  | {
      ok: false;
      stage: 'write' | 'apply';
      error: string;
      /** The apply was put off because calls were active (dialplan reloadAsteriskSipDetail). */
      deferred?: boolean;
    };

export interface EnsureInput {
  extension: string;
  /** The PBX flavour (the PBX setting), never the raw environment variable. */
  pbx: string | null;
  actor?: { actorExt: string | null; actorUserId: number | null } | null;
}

/** The companion endpoint the browser registers as, with its secret (set on the sidecar outcome only). */
export interface SidecarCredentials {
  extension: string;
  secret: string;
}

export interface EnsureResult {
  webrtc_ready: boolean;
  provisioning: WebrtcProvisioning;
  notice: WebrtcNotice | null;
  source: ReadinessSource;
  /** The sidecar's name and secret on the `sidecar` outcome; null on every other outcome. */
  sidecar: SidecarCredentials | null;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The stable notice codes; the UI translates by code. */
export const NOTICE = {
  sharedExtension: 'webrtc.sharedExtension',
  unknown: 'webrtc.unknown',
  autoDisabled: 'webrtc.autoDisabled',
  shadow: 'webrtc.shadow',
  provisionFailed: 'webrtc.provisionFailed',
  pendingApply: 'webrtc.pendingApply',
  busyLine: 'webrtc.busyLine',
  websocketServer: 'webrtc.websocketServer',
} as const;

/** Audio codecs a browser can offer; an endpoint needs at least one of them. */
export const BROWSER_AUDIO_CODECS: readonly string[] = ['opus', 'ulaw', 'alaw', 'g722'];

/** How long a failed or not-yet-live attempt is answered again instead of repeated. */
export const PROVISION_RETRY_SECONDS = 30;

/**
 * Where Issabel writes its SIP transports ([transport-udp], [transport-ws], [transport-wss],
 * ...): the file the installer's check_webrtc_transport reads first for the browser phone's
 * WebSocket transport.
 */
export const TRANSPORT_CONFIGURATION = '/etc/asterisk/pjsip_transport_additional.conf';

// ---------------------------------------------------------------------------
// Pure helpers (no network, no database)
// ---------------------------------------------------------------------------

/** true, yes or 1 -- trimmed, case-insensitive: every spelling Asterisk and the PBX GUIs use. */
export function isTrueValue(v: unknown): boolean {
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'true' || s === 'yes' || s === '1';
}

/**
 * True when Asterisk can present a DTLS certificate: it generates one, or the configured file
 * exists and this process can read it. The Desk runs as the `asterisk` account, so a file
 * this process cannot read is a file Asterisk cannot read.
 */
export function certificateUsable(certFile: unknown, autoGenerate: unknown): boolean {
  if (isTrueValue(autoGenerate)) return true;
  const file = String(certFile ?? '').trim();
  if (!file) return false;
  try {
    fs.accessSync(file, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * A codec list as Asterisk writes it -- `opus,ULAW&alaw`, `(ulaw|alaw|gsm)`, `ulaw;alaw` -- as
 * lowercase names in priority order, first occurrence wins.
 */
export function parseCodecList(v: unknown): string[] {
  const out: string[] = [];
  for (const part of String(v ?? '').split(/[,|&()]/)) {
    const codec = part.trim().toLowerCase();
    if (codec && !out.includes(codec)) out.push(codec);
  }
  return out;
}

/** One header of a live endpoint or one row of a profile, by case-insensitive name. */
function pick(record: Readonly<Record<string, unknown>> | null | undefined, name: string): string {
  if (!record) return '';
  const text = (value: unknown): string => (Array.isArray(value) ? value.join('\n') : String(value ?? ''));
  if (record[name] !== undefined) return text(record[name]);
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() === wanted) return text(value);
  }
  return '';
}

/** The endpoint facts from the EndpointDetail headers of AMI PJSIPShowEndpoint. */
export function readinessFromLiveDetail(detail: Readonly<Record<string, unknown>> | null | undefined): EndpointFacts {
  return {
    media_encryption: pick(detail, 'MediaEncryption').trim().toLowerCase(),
    ice: isTrueValue(pick(detail, 'IceSupport')),
    avpf: isTrueValue(pick(detail, 'UseAvpf')),
    rtcp_mux: isTrueValue(pick(detail, 'RtcpMux')),
    certificate: certificateUsable(pick(detail, 'DtlsCertFile'), pick(detail, 'DtlsAutoGenerateCert')),
    codecs: parseCodecList(pick(detail, 'Allow')),
    transport: pick(detail, 'Transport').trim(),
  };
}

/** The endpoint facts from asterisk.sip rows, in the Issabel and the FreePBX spelling. */
export function readinessFromProfile(profile: Record<string, string> | null | undefined): EndpointFacts {
  const row = (name: string): string => (profile && profile[name] !== undefined && profile[name] !== null ? String(profile[name]) : '');
  return {
    media_encryption: row('media_encryption').trim().toLowerCase(),
    ice: isTrueValue(row('ice_support')) || isTrueValue(row('icesupport')),
    avpf: isTrueValue(row('use_avpf')) || isTrueValue(row('avpf')),
    rtcp_mux: isTrueValue(row('rtcp_mux')),
    certificate: certificateUsable(row('dtls_cert_file'), row('dtls_auto_generate_cert')),
    codecs: parseCodecList(row('allow')),
    transport: row('transport').trim(),
  };
}

/**
 * The SIP transports of a configuration file as "transport name -> protocol", both lowercased
 * and trimmed. Comments (`;` and `#`) and blank lines are ignored, a `[section]` header may
 * carry spaces, and a section without a protocol line is absent: nothing names a protocol for
 * it, so nothing can be judged about it. Pure.
 */
export function parseTransportProtocols(text: string): Record<string, string> {
  const protocols: Record<string, string> = {};
  let section: string | null = null;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.split(/[;#]/)[0].trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      const close = line.indexOf(']');
      section = close === -1 ? null : line.slice(1, close).trim().toLowerCase() || null;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq === -1 || section === null || line.slice(0, eq).trim().toLowerCase() !== 'protocol') continue;
    const protocol = line.slice(eq + 1).trim().toLowerCase();
    if (protocol) protocols[section] = protocol;
  }
  return protocols;
}

/**
 * Can Asterisk send a request to the browser registered on the endpoint? The browser registers
 * over a WebSocket. An endpoint whose `transport` names a transport of another protocol keeps
 * that registration but cannot be reached through it: measured on Issabel 5 / Asterisk 20.12.0
 * (2026-12-02), an endpoint with WebRTC media and `transport=transport-udp` answered every
 * inbound call with CONGESTION at once, while the outbound direction worked. So an endpoint
 * without a transport is usable (Asterisk follows each contact's own transport), so is one of
 * protocol ws or wss, and any other known protocol is not. A transport the protocols do not
 * name is usable: nothing was read that could judge it (no file, an unreadable one), and the
 * answer stays what it was before the transport was judged at all.
 */
export function transportUsable(transport: string, protocols: Readonly<Record<string, string>>): boolean {
  const name = String(transport ?? '').trim().toLowerCase();
  // An own property only: a transport called `constructor` or `toString` is not in the file.
  const protocol = Object.prototype.hasOwnProperty.call(protocols, name) ? protocols[name] : undefined;
  return protocol === undefined || protocol === 'ws' || protocol === 'wss';
}

/**
 * Ready exactly when the endpoint can carry DTLS-SRTP over ICE with rtcp-mux and a certificate,
 * AND Asterisk can send the browser on it a request (transportUsable): WebRTC media behind a
 * non-WebSocket transport answered `ready` once, and every inbound call failed with CONGESTION
 * (Issabel 5, Asterisk 20.12.0, 2026-12-02). `protocols` is the transports file as
 * loadTransportProtocols reads it; without it the transport is not judged.
 */
export function isWebRTCReady(facts: EndpointFacts, protocols: Readonly<Record<string, string>> = {}): boolean {
  return (
    facts.media_encryption === 'dtls' &&
    facts.ice &&
    facts.avpf &&
    facts.rtcp_mux &&
    facts.certificate &&
    transportUsable(facts.transport, protocols)
  );
}

/** True once the transports file could not be read in this process: one debug line, never one per request. */
let transportsUnreadable = false;

/**
 * The SIP transports of the PBX by name, from Issabel's transports file (parseTransportProtocols).
 * An empty map when the file does not exist or cannot be read -- another PBX flavour, a test
 * machine, a Desk that may not read it: no transport is judged then, and readiness answers as
 * it did before the transport was judged at all. The file is read again on every call and never
 * cached (it is about a kilobyte), so a transport the administrator changed is seen at once.
 */
export function loadTransportProtocols(path: string = TRANSPORT_CONFIGURATION): Record<string, string> {
  try {
    return parseTransportProtocols(fs.readFileSync(path, 'utf8'));
  } catch (e) {
    // Debug, and once per process: the readiness route runs on every page load, and on a
    // machine without the file that would be a line per request, at a level nobody filters.
    if (!transportsUnreadable) {
      transportsUnreadable = true;
      log.debug('The SIP transports could not be read from %s, so the transport of an endpoint is not judged: %s', path, e);
    }
    return {};
  }
}

/** True when at least one of the codecs is one a browser can offer. */
export function hasBrowserCodec(codecs: readonly string[] | null | undefined): boolean {
  return (codecs ?? []).some((c) => BROWSER_AUDIO_CODECS.includes(c));
}

// ---------------------------------------------------------------------------
// Codecs: the widest audio Asterisk and the other side can carry
// ---------------------------------------------------------------------------
// Asterisk answers a browser's offer with the first codec of the ENDPOINT's allow list the offer
// also has, whatever the browser put first (codec_prefs_incoming_offer = prefer:pending). So the
// endpoint's order decides the width of the audio: with Issabel's list (ulaw,alaw,gsm,opus,g729)
// every browser call was narrowband, browser to browser too -- measured on the owner's server
// (2026-12-03): 64 kbit/s G.711 at 8 kHz, where the same browsers and the same Asterisk carry
// Opus at 48 kHz. The Desk puts the wideband codecs it has first on every endpoint a browser
// registers on.

/** The browsers' wideband codecs, best first. */
export const WIDEBAND_BROWSER_CODECS: readonly string[] = ['opus', 'g722'];
/** The order of the codec list the Desk writes for a browser endpoint. */
export const BROWSER_CODEC_ORDER: readonly string[] = ['opus', 'g722', 'ulaw', 'alaw'];
/** The list written before 1.3.0, db-manager's BROWSER_CODEC_LIST: the write says nothing when it would be this one. */
const DEFAULT_BROWSER_CODECS = 'ulaw,alaw,g722,opus';

/**
 * The codec list the Desk writes when an endpoint has no codec a browser can offer: wideband
 * first, each codec only when Asterisk has it. With no fact about Asterisk's codecs (null or
 * empty) the list of before 1.3.0, narrowband first.
 */
export function browserCodecList(available: readonly string[] | null | undefined): string[] {
  if (!available || available.length === 0) return ['ulaw', 'alaw', 'g722', 'opus'];
  const list = BROWSER_CODEC_ORDER.filter((codec) => available.includes(codec));
  return list.length ? list : ['ulaw', 'alaw'];
}

/**
 * An endpoint's codec list with its wideband codecs -- those Asterisk has -- moved to the
 * front; every other codec keeps its place, so nothing the administrator allowed is lost. The
 * same list when nothing would change, and the list unchanged when Asterisk's codecs are unknown.
 */
export function widebandFirst(codecs: readonly string[], available: readonly string[] | null | undefined): string[] {
  const current = [...(codecs ?? [])];
  if (!available) return current;
  const wide = current.filter((codec) => WIDEBAND_BROWSER_CODECS.includes(codec) && available.includes(codec));
  if (!wide.length) return current;
  return [...wide, ...current.filter((codec) => !wide.includes(codec))];
}

/** True when widebandFirst would change the endpoint's list. */
export function codecsOutdated(codecs: readonly string[], available: readonly string[] | null | undefined): boolean {
  const next = widebandFirst(codecs, available);
  return next.length !== codecs.length || next.some((codec, i) => codec !== codecs[i]);
}

/**
 * The names of the audio codecs in the output of `core show codecs audio`
 * (`audio    opus       48000/2   (Opus Codec)`), lowercase; empty when the text names none. Pure.
 */
export function parseAudioCodecs(text: string): string[] {
  const names: string[] = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const found = line.match(/^\s*audio\s+([a-z0-9_]+)\s+\d+\s*\/\s*\d+/i);
    if (found && !names.includes(found[1].toLowerCase())) names.push(found[1].toLowerCase());
  }
  return names;
}

/** How long the codec list of Asterisk is reused before it is read again (seconds). */
export const CODEC_CACHE_SECONDS = 60;
let codecsRead: { at: number; codecs: string[] | null } | null = null;

/** Forget the codec list read from Asterisk (the tests call it). */
export function resetCodecCache(): void {
  codecsRead = null;
}

/**
 * Which audio codecs Asterisk has (lowercase names), read over AMI and reused for
 * CODEC_CACHE_SECONDS; null when it cannot be told (no AMI, a late answer, a reply without the
 * listing). The browser endpoints are then written with the list of before 1.3.0.
 */
export async function asteriskAudioCodecs(): Promise<string[] | null> {
  if (codecsRead && monotonic() - codecsRead.at < CODEC_CACHE_SECONDS) return codecsRead.codecs;
  const res = await amiAction('Command', { Command: 'core show codecs audio' }, 8);
  const output = commandOutput(res);
  const codecs = output.length ? parseAudioCodecs(output.join('\n')) : null;
  codecsRead = { at: monotonic(), codecs: codecs && codecs.length ? codecs : null };
  return codecsRead.codecs;
}

/** The lines of a CLI reply over AMI: `Output` once (one line) or several times; nothing when there is none. */
function commandOutput(res: AmiActionResult | null): string[] {
  const output: unknown = res && res.response ? res.response.Output : undefined;
  if (Array.isArray(output)) return output.map((line) => String(line));
  return output === undefined || output === null ? [] : [String(output)];
}

// ---------------------------------------------------------------------------
// The SIP WebSocket server: PJSIP's, or the old driver's
// ---------------------------------------------------------------------------
// One Asterisk has one handler for the WebSocket sub-protocol `sip`, and chan_sip and PJSIP both
// ask for it: whichever module loads first keeps it, and that order differs from host to host.
// Where chan_sip kept it (measured on the owner's second server, 2026-12-03: Issabel 5, Asterisk
// 18.23.1, `websocket_enabled=yes` in sip_general_additional.conf) `res_pjsip_transport_websocket`
// declines to load, and chan_sip answers every browser REGISTER on a PJSIP endpoint with 403.
// The installer hands the WebSocket to PJSIP (installer ensure_pjsip_websocket); this read makes
// the Desk say so instead of reporting an endpoint ready that no browser can register on.

export type WebsocketServer = 'pjsip' | 'other' | 'unknown';

/**
 * Which module serves the SIP WebSocket, from the output of `module show like
 * res_pjsip_transport_websocket`: 'pjsip' when PJSIP's WebSocket transport is running, 'other'
 * when the listing names it and it is not (not loaded, or declined because chan_sip took the
 * sub-protocol), 'unknown' when no module line is there. Pure.
 */
export function parseWebsocketModuleState(text: string): WebsocketServer {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!/res_pjsip_transport_websocket\.so/.test(line)) continue;
    if (/Not Running/i.test(line)) return 'other';
    return /\bRunning\b/i.test(line) ? 'pjsip' : 'other';
  }
  return 'unknown';
}

/** How long the answer about the SIP WebSocket server is reused before it is read again (seconds). */
export const WEBSOCKET_SERVER_CACHE_SECONDS = 30;
let serverRead: { at: number; server: WebsocketServer } | null = null;

/**
 * Which module serves the SIP WebSocket, read over AMI and reused for
 * WEBSOCKET_SERVER_CACHE_SECONDS; 'unknown' when it cannot be told (no AMI, a late answer), and
 * nothing is then judged.
 */
export async function sipWebsocketServer(): Promise<WebsocketServer> {
  if (serverRead && monotonic() - serverRead.at < WEBSOCKET_SERVER_CACHE_SECONDS) return serverRead.server;
  const res = await amiAction('Command', { Command: 'module show like res_pjsip_transport_websocket' }, 5);
  const output = commandOutput(res);
  const server = output.length ? parseWebsocketModuleState(output.join('\n')) : 'unknown';
  serverRead = { at: monotonic(), server };
  return server;
}

/**
 * The `transport` parameter of a Contact URI, lowercased, or null when it has none (a
 * registration by IP). Parsed the way sip-push's parsePnParams does: angle brackets stripped,
 * everything from `?` dropped, parameters split on `;`, names case-insensitive.
 */
export function contactTransport(uri: string | null | undefined): string | null {
  if (!uri) return null;
  let body = uri.trim();
  if (body.startsWith('<')) body = body.includes('>') ? body.slice(1, body.indexOf('>')) : body.slice(1);
  body = body.split('?')[0];
  for (const part of body.split(';').slice(1)) {
    const eq = part.indexOf('=');
    const name = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (name === 'transport') return (eq === -1 ? '' : part.slice(eq + 1)).trim().toLowerCase();
  }
  return null;
}

/**
 * browser-only: no contact at all, or only WebSocket contacts (a plain page reload may drop
 * every contact for a moment, which is why none is allowed). mixed: any other contact --
 * UDP/TCP/TLS, or none named, which is a registration by IP: a desk phone or a mobile app.
 * unknown: AMI could not list them.
 */
export function classifyContacts(contacts: readonly EndpointContact[] | null | undefined): ContactClass {
  if (contacts === null || contacts === undefined) return 'unknown';
  for (const contact of contacts) {
    const transport = contactTransport(contact?.uri);
    if (transport !== 'ws' && transport !== 'wss') return 'mixed';
  }
  return 'browser-only';
}

/** A notice; `detail` is present only when there is one. */
export function notice(code: string, message: string, detail?: string | null): WebrtcNotice {
  const out: WebrtcNotice = { code, message };
  if (detail) out.detail = detail;
  return out;
}

// A password/passwd/secret/token assignment in any of the forms logs and error bodies use --
// password=..., DB_PASSWORD=..., password: ..., "password": "..." -- with the whole value: a
// quoted one up to its closing quote (or the end of the text when it is never closed), else
// the whole rest of the token (a secret may itself contain & ; :, so it is never cut short).
// The separator may close a quoted key, but never opens the value: its quote belongs to the
// value. The trailing \b keeps `secretary: John` and `tokens=5`, which are not secrets.
const SECRET_ASSIGNMENT = /(password|passwd|secret|token)\b(["']?\s*[:=]\s*)("[^"]*"?|'[^']*'?|[^\s]*)/gi;

/**
 * Database and command error text made safe to show a signed-in agent: whitespace collapsed,
 * every password/passwd/secret/token assignment replaced by `<redacted>`, cut at 300
 * characters. `no details` when nothing is left. Callers pass only an error message here --
 * never a stack trace, never an SQL statement.
 */
export function sanitizeError(text: unknown): string {
  const collapsed = String(text ?? '').replace(/\s+/g, ' ').trim();
  const redacted = collapsed.replace(SECRET_ASSIGNMENT, '$1=<redacted>');
  return Array.from(redacted).slice(0, 300).join('') || 'no details';
}

/**
 * True when automatic WebRTC provisioning is switched off: the setting WEBRTC_AUTO_PROVISION
 * (environment variable of the same name as fallback) is false, 0 or no. Anything else,
 * including unset, keeps it on.
 */
export async function autoProvisionDisabled(): Promise<boolean> {
  const raw = (await dbm.getSetting('WEBRTC_AUTO_PROVISION', env('WEBRTC_AUTO_PROVISION', ''))) ?? '';
  return ['false', '0', 'no'].includes(String(raw).trim().toLowerCase());
}

/**
 * True when the extension's device is a chan_sip device (asterisk.devices.tech = `sip`). Such a
 * device is not a PJSIP endpoint: no browser can register on it, its keyword rows are chan_sip
 * options, and a browser profile written into them would only break the phones on it. The
 * browser then gets the companion endpoint (the sidecar tier), whatever its rows say.
 */
export async function legacySipDevice(extension: string): Promise<boolean> {
  return (await dbm.getExtensionDeviceTech(extension)) === 'sip';
}

/**
 * True when the extension's effective codec list has no codec a browser can offer: its own
 * `allow` row, else (empty or unreadable profile) the PBX-wide list.
 */
export async function codecsNeedFix(profile: Record<string, string> | null): Promise<boolean> {
  const own = parseCodecList(profile ? profile.allow : '');
  if (own.length) return !hasBrowserCodec(own);
  const pbxWide = await dbm.getPbxDefaultCodecs();
  return !hasBrowserCodec(pbxWide ?? []);
}

// ---------------------------------------------------------------------------
// Provisioning: one strict write, one apply
// ---------------------------------------------------------------------------

/**
 * Enable or disable WebRTC on an extension in the PBX: the strict verified write, then -- only
 * after it succeeded -- the Desk's own flag, then one apply of the PBX configuration. Never
 * reports success for a write or an apply that failed.
 */
export async function provisionExtensionWebrtc(
  extension: string,
  enabled: boolean,
  pbx: string | null,
  opts: { fixCodecs: boolean; codecs?: string },
): Promise<ProvisionOutcome> {
  if (shadowMode()) {
    // The callers refuse first; this is the last line of defence for the one function that writes.
    log.error('WebRTC write for extension %s refused: this Desk instance runs in shadow mode', extension);
    return { ok: false, stage: 'write', error: 'shadow mode: this Desk instance never changes the PBX' };
  }
  const written = await dbm.writeExtensionWebrtc(extension, enabled, pbx, { fixCodecs: opts.fixCodecs, codecs: opts.codecs });
  if (!written.ok) {
    log.error('WebRTC write for extension %s failed: %s', extension, written.error);
    return { ok: false, stage: 'write', error: written.error };
  }
  await dbm.setUsersWebrtcFlag(extension, enabled ? 'yes' : 'no');
  const applied = await reloadAsteriskSipDetail(pbx);
  if (!applied.ok) {
    log.error('WebRTC settings for extension %s were written but the PBX did not apply them: %s', extension, applied.error);
    return { ok: false, stage: 'apply', error: applied.error ?? 'no details', ...(applied.deferred ? { deferred: true } : {}) };
  }
  log.info('WebRTC settings for extension %s written and applied', extension);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Orchestration of GET /api/webrtc/config
// ---------------------------------------------------------------------------

interface Remembered {
  provisioning: WebrtcProvisioning;
  notice: WebrtcNotice | null;
  at: number;
}

/** extension -> the provisioning run in progress (concurrent requests share it). */
const inflight = new Map<string, Promise<EnsureResult>>();
/** extension -> the last failed or not-yet-live outcome, answered again inside the retry window. */
const remembered = new Map<string, Remembered>();

/** Forget the in-flight runs, the remembered outcomes, the codec list read from Asterisk and the one-time transports-file notice (the tests call it). */
export function resetProvisioningState(): void {
  inflight.clear();
  remembered.clear();
  codecUpgradeWaiting.clear();
  resetCodecCache();
  serverRead = null;
  transportsUnreadable = false;
}

function ready(source: ReadinessSource): EnsureResult {
  return { webrtc_ready: true, provisioning: 'ready', notice: null, source, sidecar: null };
}

function notReady(provisioning: WebrtcProvisioning, n: WebrtcNotice | null, source: ReadinessSource): EnsureResult {
  return { webrtc_ready: false, provisioning, notice: n, source, sidecar: null };
}

/** The answer on a host where chan_sip, the old driver, serves the SIP WebSocket: no browser can register. */
function websocketServerBlocked(source: ReadinessSource): EnsureResult {
  return notReady(
    'blocked',
    notice(
      NOTICE.websocketServer,
      'The SIP WebSocket of this PBX is served by chan_sip, the old SIP driver, instead of PJSIP, so no browser can register. Run the MytelDesk installer again: it hands the WebSocket to PJSIP.',
    ),
    source,
  );
}

/**
 * Which entry point asked for a provisioning attempt: the config route, the manual toggle, or
 * the shared-extension guard (a repair nobody asked for from a page).
 */
type Trigger = 'webrtc-config' | 'webrtc-toggle' | 'shared-guard';

/**
 * Close one attempt of either tier: a failed or not-yet-live outcome is remembered for the retry
 * window, one info line is written, and so is the attempt's own audit row (GET requests are never
 * recorded by the audit middleware, core/audit.ts). The audit write is best-effort: an audit
 * problem must not undo a provisioning that worked.
 */
async function recordAttempt(
  ext: string,
  result: EnsureResult,
  source: ReadinessSource,
  actor: EnsureInput['actor'],
  trigger: Trigger = 'webrtc-config',
): Promise<EnsureResult> {
  if (result.provisioning === 'failed' || result.provisioning === 'pending_apply') {
    remembered.set(ext, { provisioning: result.provisioning, notice: result.notice, at: monotonic() });
  } else {
    remembered.delete(ext);
  }

  if (trigger === 'shared-guard') log.info('WebRTC shared-extension repair for extension %s: %s', ext, result.provisioning);
  else if (trigger === 'webrtc-config') log.info('WebRTC auto-provision for extension %s: %s (source=%s)', ext, result.provisioning, source);
  else log.info('WebRTC manual toggle for extension %s: %s (source=%s)', ext, result.provisioning, source);
  const label =
    trigger === 'webrtc-config' ? 'auto-provision WebRTC' : trigger === 'webrtc-toggle' ? 'manual WebRTC toggle' : 'shared-extension repair';

  // Built from an explicit field list: the sidecar secret is not among them.
  const detail = auditDetailText(
    redactAuditDetail({
      trigger,
      extension: ext,
      provisioning: result.provisioning,
      source: result.source,
      notice: result.notice ? result.notice.code : null,
      error: result.notice && result.notice.detail ? result.notice.detail : null,
    }),
  );
  try {
    await dbm.insertAuditLog('update', 'extension', {
      actorExt: actor?.actorExt ?? null,
      actorUserId: actor?.actorUserId ?? null,
      entityId: ext,
      summary: `${label}: ${result.provisioning}`,
      detail,
    });
  } catch (e) {
    log.error('audit log write failed: %s (audit record lost)', e);
  }
  return result;
}

/**
 * Run one attempt of either tier under the retry memory and the one-run rule: the last failed or
 * not-yet-live attempt of the extension is answered again while it is fresh (the Issabel apply
 * regenerates the whole PBX configuration and must not run on every page load), and a concurrent
 * request awaits the run in progress instead of starting a second.
 */
async function runAttempt(ext: string, source: ReadinessSource, actor: EnsureInput['actor'], attempt: () => Promise<EnsureResult>): Promise<EnsureResult> {
  const memo = remembered.get(ext);
  if (memo && monotonic() - memo.at < PROVISION_RETRY_SECONDS) {
    return { webrtc_ready: false, provisioning: memo.provisioning, notice: memo.notice, source, sidecar: null };
  }
  const running = inflight.get(ext);
  if (running) return running;

  const run: Promise<EnsureResult> = attempt().finally(() => {
    if (inflight.get(ext) === run) inflight.delete(ext);
  });
  inflight.set(ext, run);
  return run;
}

/** What a failed manual tier-1 step means to an administrator: the extension, and the command to run. */
function toggleWriteFailure(ext: string, stage: 'write' | 'apply', pbx: string | null): string {
  return stage === 'write'
    ? `The PBX did not accept the WebRTC settings for extension ${ext}.`
    : `The WebRTC settings for extension ${ext} were saved, but the PBX did not apply them. Run '${pbxApplyCommand(pbx)}'.`;
}

/** Tier 1: one strict write, the Desk flag, one apply, the live re-check. */
async function provision(
  ext: string,
  pbx: string | null,
  source: ReadinessSource,
  liveCodecs: string[],
  profile: Record<string, string> | null | undefined,
  actor: EnsureInput['actor'],
  trigger: Trigger = 'webrtc-config',
): Promise<EnsureResult> {
  // Which codecs the endpoint offers: the live Allow list when it has one, else the profile's
  // allow row (read here when the database fallback did not), else the PBX-wide list. `allow` is
  // written when none of them is a browser's, with the list browserCodecList makes for the codecs
  // Asterisk has; and when the browser's wideband codecs are not in front, with that same list
  // in front of the codecs the endpoint already has (widebandFirst). Without a fact about
  // Asterisk's codecs the write is the one of before 1.3.0 (BROWSER_CODEC_LIST, no `codecs`).
  const available = await asteriskAudioCodecs();
  const list = (codecs: readonly string[]): string[] =>
    !hasBrowserCodec(codecs) ? browserCodecList(available) : widebandFirst(codecs, available);
  let fixCodecs: boolean;
  let codecs: string | undefined;
  if (liveCodecs.length) {
    fixCodecs = !hasBrowserCodec(liveCodecs) || codecsOutdated(liveCodecs, available);
    if (fixCodecs) codecs = list(liveCodecs).join(',');
  } else {
    const own = profile === undefined ? await dbm.getExtensionSipProfile(ext) : profile;
    fixCodecs = await codecsNeedFix(own);
    if (fixCodecs) codecs = list(parseCodecList(own ? own.allow : '')).join(',');
  }
  if (codecs === DEFAULT_BROWSER_CODECS) codecs = undefined;

  const outcome = await provisionExtensionWebrtc(ext, true, pbx, { fixCodecs, ...(fixCodecs && codecs ? { codecs } : {}) });
  let result: EnsureResult;
  if (!outcome.ok && outcome.stage === 'apply' && outcome.deferred) {
    // Saved, and applied by the Desk itself once no call is up (dialplan scheduleDeferredApply):
    // not a failure, and not something an administrator has to run by hand.
    result = notReady(
      'pending_apply',
      notice(NOTICE.busyLine, 'The WebRTC settings were saved. Calls are active on the PBX, so they are applied as soon as the line is free.'),
      source,
    );
  } else if (!outcome.ok) {
    // An administrator who asked for the change gets the extension and the command to run; a
    // signed-in agent gets the short sentence.
    const message =
      trigger === 'webrtc-toggle'
        ? toggleWriteFailure(ext, outcome.stage, pbx)
        : outcome.stage === 'write'
          ? 'WebRTC could not be written into the PBX for this extension.'
          : 'The WebRTC settings were saved, but the PBX did not apply them.';
    result = notReady('failed', notice(NOTICE.provisionFailed, message, sanitizeError(outcome.error)), source);
  } else {
    // The live re-check decides: Asterisk shows the new profile -- usable, transport included,
    // since the write blanks the transport and a profile that still names a non-WebSocket one
    // is not live yet -- or it does not yet.
    const after = await liveEndpointDetail(ext);
    const now = after ? readinessFromLiveDetail(after) : null;
    const nowSource: ReadinessSource = after ? 'live' : source;
    result =
      now && isWebRTCReady(now, loadTransportProtocols())
        ? { webrtc_ready: true, provisioning: 'provisioned', notice: null, source: 'live', sidecar: null }
        : notReady(
            'pending_apply',
            notice(
              NOTICE.pendingApply,
              'The WebRTC settings were saved, but Asterisk has not loaded them yet. Apply the configuration in the PBX, then retry.',
            ),
            nowSource,
          );
  }
  return recordAttempt(ext, result, source, actor, trigger);
}

/** What a failed sidecar step means to an administrator. */
const SIDECAR_FAILURES: Record<'write' | 'reload' | 'astdb', string> = {
  write: 'The browser sidecar could not be written into the PBX configuration.',
  reload: 'The browser sidecar was written, but Asterisk did not load it.',
  astdb: 'The browser sidecar was written, but incoming calls could not be routed to it.',
};

/** The same steps when the sidecar is removed. */
const SIDECAR_REMOVAL_FAILURES: Record<'write' | 'reload' | 'astdb', string> = {
  write: 'The browser sidecar could not be removed from the PBX configuration.',
  reload: 'The browser sidecar was removed, but Asterisk did not reload.',
  astdb: 'The browser sidecar was removed, but incoming calls could not be taken off it.',
};

/**
 * Tier 2, the browser sidecar (services/webrtc-sidecar): the companion endpoint of an extension
 * shared with a desk phone or a mobile app. The main endpoint is never written here. The live
 * state of the sidecar decides the answer, never the write alone.
 */
async function provisionSidecarTier(
  ext: string,
  source: ReadinessSource,
  actor: EnsureInput['actor'],
  trigger: Trigger = 'webrtc-config',
): Promise<EnsureResult> {
  // The companion endpoint offers the wideband codecs first once the Desk knows which codecs
  // Asterisk has; a sidecar written with another list is written again with this one.
  setSidecarCodecs(browserCodecList(await asteriskAudioCodecs()));
  // The companion endpoint copies the dial plan context and the mailboxes of the main endpoint,
  // and shows the Desk user's display name (else the number) as its caller id name.
  const dial = (await dbm.getExtensionDialContext(ext)) ?? { context: null, mailboxes: null };
  const users = await dbm.getExtensionsWithWebrtcFromUsers();
  const displayName = (users.find((u) => String(u.extension) === ext)?.name ?? '').trim() || ext;

  const outcome = await provisionSidecar(ext, { displayName, context: dial.context, mailboxes: dial.mailboxes });
  if (!outcome.ok) {
    // The sidecar module wrote its own error line; the failure is reported, never a success.
    return recordAttempt(
      ext,
      notReady('failed', notice(NOTICE.provisionFailed, SIDECAR_FAILURES[outcome.stage], sanitizeError(outcome.error)), source),
      source,
      actor,
      trigger,
    );
  }

  // The Desk's flag follows the sidecar that now exists (written in this request or already there).
  await dbm.setUsersWebrtcFlag(ext, 'sidecar');
  const target = sidecarName(ext);
  const sidecar: SidecarCredentials = { extension: target, secret: outcome.secret };
  const liveReady = async (): Promise<boolean> => {
    const live = await liveEndpointDetail(target);
    return live !== null && isWebRTCReady(readinessFromLiveDetail(live), loadTransportProtocols());
  };
  // The live state decides. Nothing was written, so nothing was reloaded: when Asterisk does not
  // have the endpoint (a reload the Desk never saw), reload once and read again. A steady state
  // costs one read and never reloads.
  let ready = await liveReady();
  if (!ready && !outcome.written) {
    const reload = await pjsipReload();
    if (reload.ok) log.info('PJSIP reloaded for sidecar %s', target);
    else log.error('PJSIP was not reloaded for sidecar %s: %s', target, reload.error);
    ready = await liveReady();
  }
  const result: EnsureResult = ready
    ? { webrtc_ready: true, provisioning: 'sidecar', notice: null, source: 'live', sidecar }
    : notReady('failed', notice(NOTICE.provisionFailed, 'The browser sidecar was saved, but Asterisk has not loaded it yet.'), source);
  return recordAttempt(ext, result, source, actor, trigger);
}

// ---------------------------------------------------------------------------
// An extension that became shared after it was made WebRTC-ready
// ---------------------------------------------------------------------------

const SHARED_RESTORE_FAILURE =
  'The extension is shared with a desk phone or a mobile app, and its plain media profile could not be restored.';
const SHARED_RESTORE_PENDING = 'The plain media profile was saved, but Asterisk has not loaded it yet.';

/**
 * Whether the endpoint requires DTLS media: null without facts. This, not readiness, is what a
 * desk phone breaks on, and what the shared-extension repair is decided on.
 */
export function dtlsMedia(facts: EndpointFacts | null | undefined): boolean | null {
  return facts ? facts.media_encryption === 'dtls' : null;
}

/**
 * True for the state the live test of 2026-12-02 found: no sidecar, an endpoint Asterisk
 * loads with DTLS media, and a desk phone or a mobile app registered on it. The invariant: an
 * endpoint with a registered non-browser contact must not require DTLS -- Asterisk offers
 * DTLS-SRTP to a plain phone, which cannot negotiate media then. What breaks the desk phone is
 * the DTLS media alone, so the endpoint is repaired whatever else keeps the browser from using
 * it (a non-WebSocket transport, say): a sidecar settles the question (the browser is on the
 * companion), an endpoint without DTLS media has nothing to give back, and unknown devices are
 * not mixed: nothing is repaired on a guess.
 */
export function needsSharedRepair(input: {
  sidecar: boolean;
  dtlsMedia: boolean | null;
  contacts: readonly EndpointContact[] | null | undefined;
}): boolean {
  return !input.sidecar && input.dtlsMedia === true && classifyContacts(input.contacts) === 'mixed';
}

/** What reconcileSharedExtension came to. `result` is absent when nothing was attempted. */
export interface SharedReconcile {
  /** True only when the browser was given the companion endpoint in this call. */
  repaired: boolean;
  /**
   * The attempt's answer. Absent when the extension needed no repair, this instance may not
   * repair, or the decision itself could not be read.
   */
  result?: EnsureResult;
}

/**
 * The repair of an extension that became shared after it was made WebRTC-ready: the plain
 * profile is written back (one strict write, the Desk flag, one apply) and the live re-check
 * decides what the browser gets. Only an endpoint Asterisk no longer loads with DTLS media is
 * proven safe for the desk phone, and only then is the browser given the companion endpoint:
 * given it earlier, the browser would register on the main endpoint (which still requires
 * DTLS) and have to be moved later. The re-check judges the media, not whether the browser can
 * use the endpoint: one still behind a non-WebSocket transport is not usable, but as long as
 * it is DTLS the desk phone is still broken, and the companion waits. An endpoint Asterisk
 * will not show is not proven plain, so it waits like an apply that has not landed. Every
 * exit is recorded like any other attempt: one log line, one audit row, the retry memory.
 */
export async function restoreSharedExtension(
  ext: string,
  pbx: string | null,
  source: ReadinessSource,
  actor: EnsureInput['actor'],
  trigger: Trigger,
): Promise<EnsureResult> {
  const outcome = await provisionExtensionWebrtc(ext, false, pbx, { fixCodecs: false });
  if (!outcome.ok) {
    const failed = notReady('failed', notice(NOTICE.provisionFailed, SHARED_RESTORE_FAILURE, sanitizeError(outcome.error)), source);
    return recordAttempt(ext, failed, source, actor, trigger);
  }
  const after = await liveEndpointDetail(ext);
  const now = after ? readinessFromLiveDetail(after) : null;
  if (!now || dtlsMedia(now) === true) {
    const nowSource: ReadinessSource = after ? 'live' : source;
    return recordAttempt(ext, notReady('pending_apply', notice(NOTICE.pendingApply, SHARED_RESTORE_PENDING), nowSource), nowSource, actor, trigger);
  }
  return provisionSidecarTier(ext, 'live', actor, trigger);
}

/**
 * Whether the extension is in the state restoreSharedExtension repairs, read from the least
 * that decides: nothing in shadow mode or with automatic provisioning switched off, and only
 * the Desk's sidecar block for an extension that has one. Never throws: a read that fails is
 * logged and answers false -- the next trigger checks again.
 */
async function sharedRepairNeeded(ext: string): Promise<boolean> {
  try {
    if (shadowMode() || (await autoProvisionDisabled())) return false;
    if ((await listSidecars()).some((g) => g.extension === ext)) return false;
    const detail = await liveEndpointDetail(ext);
    const contacts = await endpointContacts(ext);
    return needsSharedRepair({ sidecar: false, dtlsMedia: dtlsMedia(detail ? readinessFromLiveDetail(detail) : null), contacts });
  } catch (e) {
    log.error('WebRTC shared-extension repair for extension %s could not be decided: %s', ext, e);
    return false;
  }
}

/**
 * The repair for a caller that has no browser answer to give (the shared-extension guard):
 * the decision of step 1b read again from the live state, then -- under the retry memory and
 * the one-run rule -- the same steps, recorded with the trigger `shared-guard`. Answers
 * `repaired: true` only when the browser was given the companion endpoint in this call, and
 * `{ repaired: false }` alone when nothing was attempted. Never throws: an error of the
 * attempt is logged and recorded like any failed attempt, so the retry memory keeps a
 * flapping desk phone from making the guard write again and again.
 */
export async function reconcileSharedExtension(
  ext: string,
  pbx: string | null,
  actor?: EnsureInput['actor'],
): Promise<SharedReconcile> {
  if (!(await sharedRepairNeeded(ext))) return { repaired: false };
  try {
    const result = await runAttempt(ext, 'live', actor, () => restoreSharedExtension(ext, pbx, 'live', actor, 'shared-guard'));
    return { repaired: result.provisioning === 'sidecar', result };
  } catch (e) {
    log.error('WebRTC shared-extension repair for extension %s failed: %s', ext, e);
    const failed = notReady(
      'failed',
      notice(NOTICE.provisionFailed, SHARED_RESTORE_FAILURE, sanitizeError(e instanceof Error ? e.message : String(e))),
      'live',
    );
    return { repaired: false, result: await recordAttempt(ext, failed, 'live', actor, 'shared-guard') };
  }
}

// ---------------------------------------------------------------------------
// The manual toggle
// ---------------------------------------------------------------------------

/**
 * The manual WebRTC toggle's engine (PUT /api/settings/extensions/:extension/webrtc). The
 * administrator asked for the change, so the WEBRTC_AUTO_PROVISION switch is not consulted and a
 * remembered failure does not suppress the attempt; a shadow instance never changes the PBX.
 * It shares the in-flight map with the automatic path: a toggle never runs beside a config
 * request's run of the same extension, and awaits it instead. A failed step is `failed` with
 * webrtc.provisionFailed and the sanitized reason -- never a success.
 *
 *   off  an extension with a sidecar loses it completely (group, reload, astdb keys, the device
 *       list, the Desk's flag back to no); any other endpoint gets its WebRTC profile written
 *       off (tier 1).
 *   on   an extension that has a sidecar keeps it; an endpoint that is already ready answers
 *       ready without a write -- unless a desk phone or mobile app is registered on it: then
 *       its plain profile is written back and the browser gets the sidecar (the same repair as
 *       the automatic path). A DTLS endpoint that is not ready for another reason (its
 *       transport) gets that repair first as well: the desk phone is broken by the media.
 *       Unknown or mixed contacts on any other endpoint get the sidecar (creating one never
 *       touches the main endpoint); no or WebSocket-only contacts the tier-1 conversion.
 */
export async function setExtensionWebrtcManual(extension: string, enabled: boolean, pbx: string | null): Promise<EnsureResult> {
  const ext = String(extension ?? '').trim();
  if (shadowMode()) {
    return notReady('blocked', notice(NOTICE.shadow, 'This Desk instance runs in shadow mode and never changes the PBX.'), 'none');
  }
  // chan_sip, the old driver, serves the SIP WebSocket (sipWebsocketServer): whatever the toggle
  // would write, no browser can register on it. The installer is the way out, and the answer says so.
  if ((await sipWebsocketServer()) === 'other') return websocketServerBlocked('none');
  const running = inflight.get(ext);
  if (running) return running;

  const run: Promise<EnsureResult> = toggleExtensionWebrtc(ext, enabled, pbx).finally(() => {
    if (inflight.get(ext) === run) inflight.delete(ext);
  });
  inflight.set(ext, run);
  return run;
}

/** The manual toggle's engine. setExtensionWebrtcManual holds the in-flight entry while it runs. */
async function toggleExtensionWebrtc(ext: string, enabled: boolean, pbx: string | null): Promise<EnsureResult> {
  const hasSidecar = (await listSidecars()).some((g) => g.extension === ext);

  if (!enabled) {
    if (hasSidecar) {
      const removal = await removeSidecar(ext);
      if (!removal.ok) {
        return notReady('failed', notice(NOTICE.provisionFailed, SIDECAR_REMOVAL_FAILURES[removal.stage], sanitizeError(removal.error)), 'none');
      }
      // The Desk's flag back to no (the tier-1 disable sets it itself).
      await dbm.setUsersWebrtcFlag(ext, 'no');
    } else {
      const outcome = await provisionExtensionWebrtc(ext, false, pbx, { fixCodecs: false });
      if (!outcome.ok && outcome.stage === 'apply' && outcome.deferred) {
        // Written off, applied by the Desk once no call is up: said as pending, not as a failure.
        return notReady(
          'pending_apply',
          notice(NOTICE.busyLine, 'The WebRTC settings were saved. Calls are active on the PBX, so they are applied as soon as the line is free.'),
          'none',
        );
      }
      if (!outcome.ok) {
        return notReady('failed', notice(NOTICE.provisionFailed, toggleWriteFailure(ext, outcome.stage, pbx), sanitizeError(outcome.error)), 'none');
      }
    }
    // A remembered failure of the extension says nothing about its state now.
    remembered.delete(ext);
    log.info('WebRTC disabled for extension %s (%s)', ext, hasSidecar ? 'sidecar removed' : 'profile written off');
    return { webrtc_ready: false, provisioning: 'none', notice: null, source: 'none', sidecar: null };
  }

  if (hasSidecar) return provisionSidecarTier(ext, 'live', undefined, 'webrtc-toggle');
  // Already capable -- unless the extension is shared: a desk phone or mobile app registered
  // on a WebRTC-ready endpoint cannot negotiate media, so the plain profile goes back first.
  const detail = await liveEndpointDetail(ext);
  // A chan_sip device is never written: its browser gets the companion endpoint.
  if (!detail && (await legacySipDevice(ext))) return provisionSidecarTier(ext, 'database', undefined, 'webrtc-toggle');
  const facts = detail ? readinessFromLiveDetail(detail) : null;
  const contacts = await endpointContacts(ext);
  const protocols = loadTransportProtocols();
  if (facts && isWebRTCReady(facts, protocols)) {
    return needsSharedRepair({ sidecar: false, dtlsMedia: true, contacts })
      ? restoreSharedExtension(ext, pbx, 'live', undefined, 'webrtc-toggle')
      : ready('live');
  }
  // Not ready, but DTLS with a desk phone on it (behind a non-WebSocket transport, say): the
  // same repair goes first. The sidecar tier alone never writes the main endpoint, so the desk
  // phone would stay on media it cannot negotiate.
  if (needsSharedRepair({ sidecar: false, dtlsMedia: dtlsMedia(facts), contacts })) {
    return restoreSharedExtension(ext, pbx, 'live', undefined, 'webrtc-toggle');
  }
  // The tier of the automatic path, except that unknown devices may have the sidecar: creating
  // one never touches the main endpoint, so nothing can break.
  if (contacts === null || classifyContacts(contacts) === 'mixed') return provisionSidecarTier(ext, 'live', undefined, 'webrtc-toggle');
  return provision(ext, pbx, detail ? 'live' : 'database', facts ? facts.codecs : [], undefined, undefined, 'webrtc-toggle');
}

/**
 * Step 1b of ensureExtensionWebrtc: an endpoint Asterisk loads as WebRTC. Ready was the whole
 * answer once; it still is unless the extension is shared with a desk phone or a mobile app
 * (an endpoint that became shared after it was made WebRTC-ready):
 *   * an extension that already has a sidecar answers the sidecar, whatever is registered now:
 *     the browser's identity must not move between the main endpoint and the companion as a
 *     desk phone comes and goes;
 *   * a desk phone or mobile app registered on it gets its plain profile written back first
 *     (restoreSharedExtension), and the sidecar once Asterisk shows it plain;
 *   * anything else is ready.
 * Shadow mode and WEBRTC_AUTO_PROVISION=false answer ready without a read of either and
 * without a write: by the administrator's choice this instance changes nothing -- and the
 * sidecar tier does write (it asserts the astdb keys), which a shadow instance refuses.
 */
async function readyEndpoint(ext: string, pbx: string | null, actor: EnsureInput['actor']): Promise<EnsureResult> {
  if (shadowMode() || (await autoProvisionDisabled())) return ready('live');
  // The sidecars are read from the Desk's own block: the database does not say which extensions have one.
  if ((await listSidecars()).some((g) => g.extension === ext)) {
    return runAttempt(ext, 'live', actor, () => provisionSidecarTier(ext, 'live', actor));
  }
  const contacts = await endpointContacts(ext);
  // Step 1 found the endpoint ready, so it is DTLS: whether a desk phone sits on it decides here.
  if (!needsSharedRepair({ sidecar: false, dtlsMedia: true, contacts })) return ready('live');
  return runAttempt(ext, 'live', actor, () => restoreSharedExtension(ext, pbx, 'live', actor, 'webrtc-config'));
}

/** How long a codec upgrade whose apply was put off or failed is left alone before it is asked for again. */
export const CODEC_UPGRADE_RETRY_SECONDS = 300;
/** extension -> when its codec upgrade last did not complete. */
const codecUpgradeWaiting = new Map<string, number>();

/**
 * The codec upgrade of a ready endpoint that Asterisk has not shown yet is not asked for again
 * before CODEC_UPGRADE_RETRY_SECONDS: the line was busy or the apply failed, the endpoint works
 * as it is, and the put-off apply runs on its own once no call is up.
 */
function codecUpgradeWaits(ext: string): boolean {
  const at = codecUpgradeWaiting.get(ext);
  return at !== undefined && monotonic() - at < CODEC_UPGRADE_RETRY_SECONDS;
}

/**
 * A ready endpoint a browser registers on alone (tier 1) keeps the codec order Asterisk loaded:
 * Issabel's own list, narrowband first. Write the list wideband first (widebandFirst), apply, and
 * read the endpoint again. The answer stays ready whatever the apply did -- the endpoint carries
 * calls as it is, only the width of its audio is still the old one.
 */
async function upgradeEndpointCodecs(
  ext: string,
  pbx: string | null,
  codecs: readonly string[],
  available: string[] | null,
  actor: EnsureInput['actor'],
): Promise<EnsureResult> {
  const wanted = widebandFirst(codecs, available);
  if (!(await dbm.setExtensionCodecsInPbx(ext, wanted.join(',')))) {
    log.error('The codecs of extension %s were not updated in the PBX (wanted %s)', ext, wanted.join(','));
    codecUpgradeWaiting.set(ext, monotonic());
    return ready('live');
  }
  const applied = await reloadAsteriskSipDetail(pbx);
  if (!applied.ok) {
    log.warning('The codecs of extension %s were saved (%s), but the PBX did not apply them: %s', ext, wanted.join(','), applied.error);
    codecUpgradeWaiting.set(ext, monotonic());
    return ready('live');
  }
  const after = await liveEndpointDetail(ext);
  const now = after ? readinessFromLiveDetail(after) : null;
  if (now && isWebRTCReady(now, loadTransportProtocols()) && !codecsOutdated(now.codecs, available)) {
    codecUpgradeWaiting.delete(ext);
    log.info('Codecs of extension %s are now wideband first: %s', ext, now.codecs.join(','));
  } else {
    codecUpgradeWaiting.set(ext, monotonic());
    log.warning('The codecs of extension %s were saved (%s), but Asterisk shows %s', ext, wanted.join(','), now ? now.codecs.join(',') : 'nothing');
  }
  return ready('live');
}

/**
 * Step 1a of ensureExtensionWebrtc for a ready endpoint: when the browser's wideband codecs
 * Asterisk has are not in front of its list, the list is rewritten once (upgradeEndpointCodecs).
 * Null when nothing is to do, or when it is not asked for again yet.
 *
 * An extension with a sidecar answers the sidecar, whose codecs provisionSidecarTier writes; an
 * endpoint a desk phone or a mobile app sits on is not rewritten. Both are decided here, before
 * the one-run rule: readyEndpoint applies that rule itself, and a run waiting on its own entry
 * would never answer.
 */
async function upgradeCodecsIfOutdated(
  ext: string,
  pbx: string | null,
  codecs: readonly string[],
  actor: EnsureInput['actor'],
): Promise<EnsureResult | null> {
  if (shadowMode() || (await autoProvisionDisabled())) return null;
  if (codecUpgradeWaits(ext)) return null;
  if ((await listSidecars()).some((g) => g.extension === ext)) return null;
  const contacts = await endpointContacts(ext);
  // Not on a guess either: the devices on the endpoint could not be read.
  if (contacts === null || classifyContacts(contacts) !== 'browser-only') return null;
  const available = await asteriskAudioCodecs();
  if (!codecsOutdated(codecs, available)) return null;
  return runAttempt(ext, 'live', actor, () => upgradeEndpointCodecs(ext, pbx, codecs, available, actor));
}

/**
 * The readiness answer for one extension, provisioning it when that is allowed:
 *
 *  0. chan_sip, the old SIP driver, serves the SIP WebSocket (sipWebsocketServer): no browser can
 *     register, whatever the endpoint says. Blocked, with the installer as the way out. Asked
 *     first, and never in shadow mode, which answers about itself.
 *  1. Live endpoint (AMI), media and transport: the browser registers over a WebSocket, and
 *     an endpoint pinned to a non-WebSocket transport cannot be sent a single request. Not
 *     ready -> step 4. Ready -> step 1a.
 *  1a. Ready: the codec order wideband first for an endpoint a browser registers on alone
 *      (upgradeCodecsIfOutdated). The answer stays ready whatever the apply did. Then step 1b.
 *  1b. Ready, unless the extension is shared: an extension that already has a sidecar answers
 *      the sidecar whatever is registered now; a desk phone or mobile app registered on the
 *      endpoint gets its plain profile written back first (restoreSharedExtension) and the
 *      sidecar once Asterisk shows it plain. Shadow mode and WEBRTC_AUTO_PROVISION=false are
 *      ready without a read of either (see readyEndpoint).
 *  2. (AMI silent) Database profile, judged by the same rules. Unreadable -> unknown. A chan_sip
 *     device (legacySipDevice) is never judged ready from its rows: they are chan_sip options and
 *     Asterisk has no endpoint to load them into.
 *  3. Ready profile -> done.
 *  4. Shadow mode never changes the PBX.
 *  5. Automatic provisioning switched off.
 *  6. No SIP account in the PBX: writing keyword rows would create a broken partial endpoint.
 *  7. Registered devices unknown -> unknown.
 *  8. Which tier. A chan_sip device gets the browser sidecar, whatever its rows say and whatever
 *     is registered (it cannot carry a browser, and writing it would break its phones). An
 *     extension that already has a sidecar keeps it, whatever is registered now (a desk phone
 *     that is switched off does not move it back). A DTLS endpoint with a desk phone or mobile
 *     app on it gets its plain profile written back first, whatever else made it unusable (its
 *     transport, say: the sidecar tier alone would never write the main endpoint, and the DTLS
 *     media is what breaks the phone), and the sidecar once Asterisk shows it plain. Any other
 *     desk phone or mobile app that is registered gets the browser sidecar, and its own endpoint
 *     is never written; anything else is converted itself (tier 1).
 *  9./10./11. Retry memory, one run per extension, then the write, the apply and the re-check
 *     (which judges the transport too: `provisioned` only once Asterisk shows it usable).
 */
export async function ensureExtensionWebrtc(input: EnsureInput): Promise<EnsureResult> {
  const ext = String(input.extension ?? '').trim();
  const pbx = input.pbx ?? null;

  // 0. chan_sip, the old driver, serves the SIP WebSocket, so nothing this Desk writes makes a
  // browser register (see sipWebsocketServer). A short answer, before anything is read or written.
  if (!(await shadowMode()) && (await sipWebsocketServer()) === 'other') {
    const detail = await liveEndpointDetail(ext);
    return websocketServerBlocked(detail ? 'live' : 'database');
  }

  // 1. What Asterisk loaded, with the transports it names: the file is read once per request.
  const protocols = loadTransportProtocols();
  const detail = await liveEndpointDetail(ext);
  let source: ReadinessSource;
  let liveCodecs: string[] = [];
  let profile: Record<string, string> | null | undefined;
  let liveFacts: EndpointFacts | null = null;
  let legacy = false;
  if (detail) {
    liveFacts = readinessFromLiveDetail(detail);
    if (isWebRTCReady(liveFacts, protocols)) {
      // Step 1a: the codec order, wideband first, for an endpoint a browser registers on alone.
      const upgraded = await upgradeCodecsIfOutdated(ext, pbx, liveFacts.codecs, input.actor);
      if (upgraded) return upgraded;
      return readyEndpoint(ext, pbx, input.actor);
    }
    liveCodecs = liveFacts.codecs;
    source = 'live';
  } else {
    // 2. AMI could not answer: the database profile, which shows intent only.
    profile = await dbm.getExtensionSipProfile(ext);
    if (profile === null) {
      return notReady(
        'unknown',
        notice(NOTICE.unknown, 'The WebRTC state of this extension could not be read from Asterisk or the PBX database.'),
        'none',
      );
    }
    source = 'database';
    legacy = await legacySipDevice(ext);
    // 3. The rows of a chan_sip device are chan_sip options, never a browser profile.
    if (!legacy && isWebRTCReady(readinessFromProfile(profile), protocols)) return ready('database');
  }

  // 4.
  if (shadowMode()) {
    return notReady('blocked', notice(NOTICE.shadow, 'This Desk instance runs in shadow mode and never changes the PBX.'), source);
  }
  // 5.
  if (await autoProvisionDisabled()) {
    return notReady(
      'disabled',
      notice(
        NOTICE.autoDisabled,
        'Automatic WebRTC provisioning is switched off (WEBRTC_AUTO_PROVISION). Ask the administrator to enable WebRTC for this extension.',
      ),
      source,
    );
  }
  // 6.
  if (source === 'database' && !(profile && profile.secret)) {
    return notReady(
      'blocked',
      notice(NOTICE.unknown, `The PBX has no SIP account for extension ${ext}, so WebRTC cannot be enabled for it.`),
      source,
    );
  }
  // 7. The registered devices of a chan_sip device are not PJSIP contacts and decide nothing.
  const contacts = legacy ? [] : await endpointContacts(ext);
  if (contacts === null) {
    return notReady(
      'unknown',
      notice(NOTICE.unknown, 'The devices registered on this extension could not be read, so WebRTC was not enabled automatically.'),
      source,
    );
  }
  // 8. Which tier (see the list above). The sidecars are read from the Desk's own block: the
  // database does not say which extensions have one.
  const sidecars = await listSidecars();
  const hasSidecar = sidecars.some((g) => g.extension === ext);
  // A DTLS endpoint with a desk phone on it, unusable for another reason (its transport, say):
  // the sidecar tier alone would never write the main endpoint, and the desk phone would stay
  // on media it cannot negotiate. The plain profile goes back first, as in step 1b. On the
  // database fallback path there are no live facts, so nothing is repaired on a guess.
  if (needsSharedRepair({ sidecar: hasSidecar, dtlsMedia: dtlsMedia(liveFacts), contacts })) {
    return runAttempt(ext, source, input.actor, () => restoreSharedExtension(ext, pbx, source, input.actor, 'webrtc-config'));
  }
  return runAttempt(ext, source, input.actor, () =>
    legacy || hasSidecar || classifyContacts(contacts) === 'mixed'
      ? provisionSidecarTier(ext, source, input.actor)
      : provision(ext, pbx, source, liveCodecs, profile, input.actor),
  );
}
