/**
 * WebRTC readiness and ICE configuration for the browser phone.
 *
 * Pure: no imports, no DOM. Maps the `GET /api/webrtc/config` response to the
 * internal config (with safe defaults for an older server that sends only the
 * three original fields), and builds the peer-connection configuration sip.js
 * hands to `RTCPeerConnection` from the ICE servers the server sent.
 */

/** The provisioning outcomes the server documents. Anything else reads as `unknown`. */
export type WebRtcProvisioning =
  | 'none'
  | 'ready'
  | 'provisioned'
  | 'pending_apply'
  | 'blocked'
  | 'failed'
  | 'disabled'
  | 'unknown';

export interface WebRtcNotice {
  /** Stable server code (`webrtc.sharedExtension`, ...); the UI translates by code. */
  code: string;
  /** English administrator sentence; may be empty. */
  message: string;
  /** Sanitized error for the administrator; null when absent. */
  detail: string | null;
  /** `message` and `detail` joined for display: the detail is appended after
   *  " — " only when present. Empty when the server sent neither. */
  adminText: string;
}

export interface WebRtcConfig {
  server: string;
  /** SIP identity used to register. An extension that also serves a desk phone
   *  registers under a companion id such as `2w`: never show this to the user. */
  extension: string | null;
  extension_secret: string | null;
  /** What the user is shown as their number: `display_extension` when the server
   *  sent one, otherwise the SIP identity. */
  displayExtension: string | null;
  /** False only when the server said so: the extension cannot carry WebRTC media. */
  webrtcReady: boolean;
  provisioning: WebRtcProvisioning;
  /** Why the browser phone cannot be used right now; null when it can. */
  notice: WebRtcNotice | null;
  /** The server's STUN/TURN servers, already filtered; empty when it sent none. */
  iceServers: RTCIceServer[];
}

/** Used only when the server lists no ICE server of its own (WEBRTC-06). */
export const PUBLIC_STUN_FALLBACK: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
];

/** Documented notice codes -> the i18n key that explains them to the agent. */
export const WEBRTC_NOTICE_KEYS: Readonly<Record<string, string>> = {
  'webrtc.sharedExtension': 'softphone.webrtc.sharedExtension',
  'webrtc.unknown': 'softphone.webrtc.unknown',
  'webrtc.autoDisabled': 'softphone.webrtc.autoDisabled',
  'webrtc.shadow': 'softphone.webrtc.shadow',
  'webrtc.provisionFailed': 'softphone.webrtc.provisionFailed',
  'webrtc.pendingApply': 'softphone.webrtc.pendingApply',
  'webrtc.busyLine': 'softphone.webrtc.busyLine',
  'webrtc.websocketServer': 'softphone.webrtc.websocketServer',
};

const PROVISIONING_VALUES: readonly WebRtcProvisioning[] = [
  'none', 'ready', 'provisioned', 'pending_apply', 'blocked', 'failed', 'disabled', 'unknown',
];

const ICE_SCHEME = /^(stun|turn|turns):/i;

/** The i18n key for a documented code; null for any other code (the UI then falls
 *  back to the title plus the server message). */
export function noticeTextKey(code: string): string | null {
  return Object.prototype.hasOwnProperty.call(WEBRTC_NOTICE_KEYS, code) ? WEBRTC_NOTICE_KEYS[code] : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** A trimmed non-empty string, or null. */
function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function readNotice(value: unknown): WebRtcNotice | null {
  if (!isRecord(value)) return null;
  const code = text(value.code);
  // Without a stable code there is nothing to translate: not a usable notice.
  if (code === null) return null;
  const message = typeof value.message === 'string' ? value.message.trim() : '';
  const detail = text(value.detail);
  const parts = detail === null ? [message] : [message, detail];
  return { code, message, detail, adminText: parts.filter(Boolean).join(' — ') };
}

/** One ICE URL, trimmed with its scheme in lower case; null unless it is STUN or TURN. */
function iceUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const url = value.trim();
  if (!ICE_SCHEME.test(url)) return null;
  const colon = url.indexOf(':');
  return url.slice(0, colon).toLowerCase() + url.slice(colon);
}

/** A copy of an `ice_servers` entry that is safe to hand to `RTCPeerConnection`, or
 *  null when it carries no STUN/TURN URL (T-06-01: junk never reaches the browser). */
function readIceServer(value: unknown): RTCIceServer | null {
  if (!isRecord(value)) return null;
  let urls: string | string[];
  if (typeof value.urls === 'string') {
    const url = iceUrl(value.urls);
    if (url === null) return null;
    urls = url;
  } else if (Array.isArray(value.urls)) {
    const list = value.urls.map(iceUrl).filter((url): url is string => url !== null);
    if (list.length === 0) return null;
    urls = list;
  } else {
    return null;
  }
  const server: RTCIceServer = { urls };
  // Copied only as non-empty strings, so null/blank placeholders from the API
  // do not become an empty TURN credential.
  if (typeof value.username === 'string' && value.username.trim() !== '') server.username = value.username;
  if (typeof value.credential === 'string' && value.credential.trim() !== '') server.credential = value.credential;
  return server;
}

/** API response -> internal config. Every read goes through here: the four newer
 *  fields are optional, and an older server sends only `server`, `extension` and
 *  `extension_secret` (then treated as ready, as it always was). */
export function normalizeWebRtcConfig(data: unknown): WebRtcConfig {
  const record = isRecord(data) ? data : {};
  const server = typeof record.server === 'string' ? record.server : '';
  const extension = text(record.extension);
  const extension_secret = text(record.extension_secret);
  // Readiness is decided by `webrtc_ready` alone; a provisioning value this
  // build does not know (a newer server's `sidecar`, say) never overrides it.
  const webrtcReady = typeof record.webrtc_ready === 'boolean' ? record.webrtc_ready : true;
  const provisioning = PROVISIONING_VALUES.includes(record.provisioning as WebRtcProvisioning)
    ? (record.provisioning as WebRtcProvisioning)
    : 'unknown';

  let notice = readNotice(record.notice);
  // Never unusable without an explanation. Without an extension the existing
  // credentials hint already says why, so no notice is added there.
  if (!webrtcReady && notice === null && extension !== null) {
    notice = { code: 'webrtc.unknown', message: '', detail: null, adminText: '' };
  }

  const iceServers: RTCIceServer[] = [];
  if (Array.isArray(record.ice_servers)) {
    for (const entry of record.ice_servers) {
      const server = readIceServer(entry);
      if (server) iceServers.push(server);
    }
  }

  return {
    server,
    extension,
    extension_secret,
    displayExtension: text(record.display_extension) ?? extension,
    webrtcReady,
    provisioning,
    notice,
    iceServers,
  };
}

/** The registration a config means: at which server, under which SIP identity, with which
 *  secret. Two configs with the same key register the same way whatever else they say (the
 *  readiness wording, the provisioning, the ICE servers, the number shown to the user), so
 *  a refreshed config is another registration only when its key differs. The empty string
 *  when the config cannot register (no server, no extension or no secret), which is never
 *  a key: that answer can drop a phone but never moves it. */
export function registrationKey(cfg: WebRtcConfig | null | undefined): string {
  if (!cfg) return '';
  const server = cfg.server.trim();
  const extension = cfg.extension?.trim() ?? '';
  const secret = cfg.extension_secret?.trim() ?? '';
  if (!server || !extension || !secret) return '';
  return server + '\n' + extension + '\n' + secret;
}

/** A fresh `RTCConfiguration` for one peer connection: copies of the given ICE
 *  servers that carry a `urls` value, or copies of `PUBLIC_STUN_FALLBACK` when
 *  nothing usable was given (the public fallback is used only then). */
export function peerConnectionConfig(iceServers?: RTCIceServer[]): RTCConfiguration {
  const copies: RTCIceServer[] = [];
  for (const entry of iceServers ?? []) {
    if (!entry || !entry.urls) continue;
    copies.push({ ...entry, urls: Array.isArray(entry.urls) ? [...entry.urls] : entry.urls });
  }
  return {
    iceServers: copies.length > 0 ? copies : PUBLIC_STUN_FALLBACK.map((entry) => ({ ...entry })),
    iceCandidatePoolSize: 1,
  };
}
