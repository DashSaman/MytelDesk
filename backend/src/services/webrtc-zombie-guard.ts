/**
 * WebRTC zombie-call guard: end the calls a closed browser tab leaves behind.
 *
 * Closing the tab in the middle of a call does not end the call in Asterisk (verified
 * 2026-12-01 on Asterisk 20.12.0 behind the Apache WebSocket proxy): the WebSocket closes,
 * Asterisk removes the contact ("Removed contact ... due to shutdown"), and the channel lives
 * on -- `PJSIP/2-00000000` stayed `Up` in Echo() until it was hung up by hand, and calls left
 * in `Ring` on a sidecar endpoint stayed open as well. The agent looks busy forever.
 *
 * The rule: an endpoint whose live MediaEncryption is `dtls` can only carry browser media, so
 * a channel of that endpoint which is ringing or up while the endpoint has NO registered
 * contact has nobody on the line. It is a zombie, and it is hung up through AMI.
 *
 * All three conditions are read again from Asterisk right before a hang-up; the content of an
 * event decides nothing:
 *   1. the endpoint is DTLS-only (the live EndpointDetail: liveEndpointDetail),
 *   2. it has no registered contact (endpointContacts answers []; unknown never counts),
 *   3. the channel is named `PJSIP/<endpoint>-...` -- exactly that endpoint -- and is in state
 *      Ring, Ringing or Up.
 * A read that fails answers "nothing to do", never a hang-up.
 *
 * Triggers: every ContactStatus event of that AOR (after ZOMBIE_GRACE_SECONDS: a plain page
 * reload drops every contact for a moment, so the browser may be coming back), and -- as the
 * safety net for an event that never reached the Desk -- a sweep every ZOMBIE_SWEEP_SECONDS
 * over the extensions of the active Desk users and over the browser sidecars (`{ext}w`, which
 * also have their astdb keys re-asserted there).
 *
 * The reads go through the gateway's AMI client (services/sip-push), the one state-changing
 * action -- Hangup -- through the call monitor's connection, as hangupCall does. A shadow
 * instance returns before the first read.
 *
 * Nothing runs at import time. sip-push never imports this module (the listener is the only
 * link between the two), so there is no import cycle.
 */

import { auditDetailText, redactAuditDetail } from '../core/audit';
import { getLogger } from '../core/logger';
import { createTask, truthy } from '../core/py';
import { runtime } from '../core/runtime';
import { shadowMode } from '../core/shadow';
import * as dbm from '../db/db-manager';
import * as sipPush from './sip-push';
import type { AmiMessage, EndpointContact } from './sip-push';
import { readinessFromLiveDetail } from './webrtc-readiness';
import { assertSidecarAstdb, listSidecars, sidecarName } from './webrtc-sidecar';

const log = getLogger('services.webrtc_zombie_guard');

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

/** Seconds between a ContactStatus event and the check of its AOR: the browser may be coming back. */
export const ZOMBIE_GRACE_SECONDS = 10;

/** Seconds between two sweeps over the extensions of the active Desk users. */
export const ZOMBIE_SWEEP_SECONDS = 300;

/** One channel of AMI CoreShowChannels, as far as the decision reads it. */
export interface ChannelRow {
  /** The channel name: `PJSIP/<endpoint>-<sequence>`. */
  Channel: string;
  /** The state as text (Up, Ring, Ringing, Down, ...) where a list carries it. */
  State?: string;
  /** The numeric state Asterisk's CoreShowChannel rows carry: 4 Ring, 5 Ringing, 6 Up. */
  ChannelState?: string;
  Uniqueid?: string;
}

// ---------------------------------------------------------------------------
// The decision (pure: no network, no database)
// ---------------------------------------------------------------------------

/** Ringing or up, as text. */
const LIVE_STATES: ReadonlySet<string> = new Set(['ring', 'ringing', 'up']);
/** ast_state_t: AST_STATE_RING, AST_STATE_RINGING, AST_STATE_UP. */
const LIVE_CHANNEL_STATES: ReadonlySet<string> = new Set(['4', '5', '6']);

/**
 * True only when the endpoint Asterisk loaded has `media_encryption=dtls`. Such an endpoint
 * cannot carry the plain RTP a desk phone or a mobile app offers, which is what makes the
 * rule below safe: when it has no contact, no device of any kind is on it.
 */
export function isDtlsEndpoint(endpointDetail: Readonly<Record<string, unknown>> | null | undefined): boolean {
  return !!endpointDetail && readinessFromLiveDetail(endpointDetail).media_encryption === 'dtls';
}

/** Ringing or up: by the text state when the row has one, else by Asterisk's number. */
function isLiveChannel(row: ChannelRow): boolean {
  const state = String(row.State ?? '').trim();
  if (state) return LIVE_STATES.has(state.toLowerCase());
  return LIVE_CHANNEL_STATES.has(String(row.ChannelState ?? '').trim());
}

/**
 * The channels to hang up: those named `PJSIP/<extension>-...` (the hyphen keeps extension 2
 * away from the channels of extension 21) which are ringing or up. An empty list when the
 * endpoint is not DTLS-only, and when a contact is registered or the contacts are unknown.
 * A browser sidecar (services/webrtc-sidecar: AOR `2w`, channels `PJSIP/2w-...`) is checked
 * as `2w` and then matches exactly its own channels. A name is listed once.
 */
export function zombieChannels(
  extension: string,
  endpointDetail: Readonly<Record<string, unknown>> | null | undefined,
  contacts: readonly EndpointContact[] | null | undefined,
  channels: readonly ChannelRow[],
): string[] {
  if (!isDtlsEndpoint(endpointDetail)) return [];
  if (contacts === null || contacts === undefined || contacts.length > 0) return [];
  const prefix = `PJSIP/${extension}-`;
  const names: string[] = [];
  for (const row of channels) {
    const name = String(row?.Channel ?? '');
    if (!name.startsWith(prefix) || !isLiveChannel(row)) continue;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** AOR -> the timer that will check it. One per AOR: the earliest event wins. */
const grace = new Map<string, ReturnType<typeof setTimeout>>();
/** The extensions being checked right now: one check per extension at a time. */
const checking = new Set<string>();
/** The sweep interval while the guard runs. */
let sweepTimer: ReturnType<typeof setInterval> | null = null;
/** True while a sweep runs: one sweep at a time. */
let sweeping = false;
let running = false;

/** A timer must never keep the process alive. unref() exists on Node, not under every fake timer. */
function unrefTimer(timer: { unref?: () => void } | null | undefined): void {
  if (timer && typeof timer.unref === 'function') timer.unref();
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/**
 * One audit_log row for a hung-up channel (the audit middleware records API mutations only).
 * Best-effort: the hang-up already happened, so an audit problem is logged and changes nothing.
 */
async function auditHangup(extension: string, victim: string, uniqueid: string | null): Promise<void> {
  const detail = auditDetailText(redactAuditDetail({ guard: 'zombie guard', extension, channel: victim, uniqueid }));
  try {
    await dbm.insertAuditLog('update', 'extension', { entityId: extension, summary: `zombie guard: hung up ${victim}`, detail });
  } catch (e) {
    log.error('zombie guard: audit log write failed for %s on extension %s: %s (audit record lost)', victim, extension, e);
  }
}

/**
 * Read the extension's live state and hang up its zombie channels. Answers the names of the
 * channels it hung up -- empty when there are none, when the guard is not running, in shadow
 * mode, while a check of this extension is already running, or when anything could not be read.
 * Never throws: a failed check must not take the server down, and the next trigger checks again.
 */
export async function checkExtensionZombies(extension: string): Promise<string[]> {
  if (!running || shadowMode()) return [];
  if (checking.has(extension)) return [];
  checking.add(extension);
  try {
    // 1. A WebRTC-only endpoint.
    const detail = await sipPush.liveEndpointDetail(extension);
    if (!isDtlsEndpoint(detail)) return [];
    // 2. No registered contact. Unknown never counts: the browser may have come back.
    const contacts = await sipPush.endpointContacts(extension);
    if (contacts === null || contacts === undefined || contacts.length > 0) return [];
    // 3. The call monitor (the realtime step's connection): its Hangup is the one write here.
    const monitor = runtime.monitor;
    if (!monitor) return [];
    // 4. Every channel Asterisk has right now.
    const msgs = await monitor.sendActionWithEvents('CoreShowChannels', null, 'CoreShowChannelsComplete');
    if (msgs === null) return [];
    const rows: ChannelRow[] = [];
    for (const m of msgs) {
      if (m.Event !== 'CoreShowChannel') continue;
      rows.push({ Channel: String(m.Channel ?? ''), State: m.State, ChannelState: m.ChannelState, Uniqueid: m.Uniqueid });
    }
    // 5. The decision.
    const victims = zombieChannels(extension, detail, contacts, rows);
    if (victims.length === 0) return [];
    // 6. Hang up, log and audit one by one. A refused hang-up is logged and not audited.
    const hung: string[] = [];
    for (const victim of victims) {
      const resp = await monitor.sendAsync('Hangup', { Channel: victim });
      if (resp === null || !/Response:\s*Success/i.test(resp)) {
        log.error('zombie guard: hangup of %s on extension %s failed: %s', victim, extension, resp || 'no response');
        continue;
      }
      log.info('zombie guard: hung up %s on extension %s (WebRTC-only endpoint without a registered contact)', victim, extension);
      await auditHangup(extension, victim, rows.find((r) => r.Channel === victim)?.Uniqueid ?? null);
      hung.push(victim);
    }
    return hung;
  } catch (e) {
    log.error('zombie guard: check of extension %s failed: %s', extension, e);
    return [];
  } finally {
    checking.delete(extension);
  }
}

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

/**
 * A ContactStatus event of the gateway's AMI client: the AOR is checked once the grace period
 * is over. One timer per AOR, so a flapping contact cannot postpone the check forever. The
 * event's content decides nothing -- the check reads the live state itself.
 */
export function onContactStatus(ev: AmiMessage): void {
  const aor = String(ev.AOR || ev.EndpointName || '').trim();
  if (!aor || !running) return;
  if (grace.has(aor)) return;
  const timer = setTimeout(() => {
    grace.delete(aor);
    createTask(checkExtensionZombies(aor));
  }, ZOMBIE_GRACE_SECONDS * 1000);
  unrefTimer(timer);
  grace.set(aor, timer);
}

// ---------------------------------------------------------------------------
// The sweep (the safety net for an event that never reached the Desk)
// ---------------------------------------------------------------------------

/**
 * The extensions to sweep: those of the active Desk users, distinct, in first-seen order.
 * `users` are the rows of db-manager getAllUsers; only `extension` and `is_active` are read.
 */
export function activeDeskExtensions(users: readonly Readonly<Record<string, unknown>>[] | null | undefined): string[] {
  const out: string[] = [];
  for (const user of users ?? []) {
    if (!truthy(user?.is_active)) continue;
    const extension = String(user.extension ?? '').trim();
    if (extension && !out.includes(extension)) out.push(extension);
  }
  return out;
}

/**
 * The browser sidecars' pass of the sweep. A sidecar (services/webrtc-sidecar) is the companion
 * endpoint `{ext}w` of an extension that is shared with a desk phone or a mobile app; it is not
 * an extension of a Desk user, so the users' pass never reaches it. Issabel rewrites the device
 * list of an extension whenever it is saved in its panel, so the astdb keys that route calls to
 * the sidecar are re-asserted here (reads, a write only on a mismatch), then its channels are
 * checked like any other's: a call left in Ring on the sidecar after the browser was closed is a
 * zombie. A shadow instance changes nothing, so it skips this pass entirely. A failure of one
 * sidecar is logged and the others are still checked. Answers how many channels were hung up.
 */
async function sweepSidecars(): Promise<number> {
  if (shadowMode()) return 0;
  let hung = 0;
  for (const sidecar of await listSidecars()) {
    try {
      const asserted = await assertSidecarAstdb(sidecar.extension);
      if (!asserted.ok) {
        log.error('zombie guard: the astdb keys of sidecar %sw could not be re-asserted: %s', sidecar.extension, asserted.error);
      }
    } catch (e) {
      log.error('zombie guard: the astdb keys of sidecar %sw could not be re-asserted: %s', sidecar.extension, e);
    }
    hung += (await checkExtensionZombies(sidecarName(sidecar.extension))).length;
  }
  return hung;
}

/**
 * Check every extension of an active Desk user, one after the other, and then every browser
 * sidecar. Answers how many channels were hung up. One sweep at a time: a second call while one
 * runs answers 0 at once. A failed user read is logged and changes nothing.
 */
export async function sweepZombies(): Promise<number> {
  if (sweeping) return 0;
  sweeping = true;
  try {
    const users = await dbm.getAllUsers();
    let hung = 0;
    for (const extension of activeDeskExtensions(users)) {
      hung += (await checkExtensionZombies(extension)).length;
    }
    try {
      hung += await sweepSidecars();
    } catch (e) {
      log.error('zombie guard: sidecar sweep failed: %s', e);
    }
    return hung;
  } catch (e) {
    log.error('zombie guard: sweep failed: %s', e);
    return 0;
  } finally {
    sweeping = false;
  }
}

/**
 * Start the guard: it listens to the ContactStatus events from now on, and sweeps the active
 * Desk users' extensions every ZOMBIE_SWEEP_SECONDS. It hangs up through the call monitor, so
 * without one (the realtime step could not connect) nothing is registered.
 */
export function startZombieGuard(): void {
  if (running) return;
  if (!runtime.monitor) {
    log.warning('zombie guard not started: no AMI monitor');
    return;
  }
  running = true;
  sipPush.setContactStatusListener((ev) => onContactStatus(ev));
  sweepTimer = setInterval(() => {
    if (running) createTask(sweepZombies());
  }, ZOMBIE_SWEEP_SECONDS * 1000);
  unrefTimer(sweepTimer);
  log.info('zombie guard started (grace %ss, sweep every %ss)', ZOMBIE_GRACE_SECONDS, ZOMBIE_SWEEP_SECONDS);
}

/**
 * Stop the guard: pending checks and the sweep interval are dropped, and no event is acted on
 * any more. A check that is already reading Asterisk finishes on its own. Twice is harmless.
 */
export function stopZombieGuard(): void {
  for (const timer of grace.values()) clearTimeout(timer);
  grace.clear();
  if (sweepTimer !== null) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  running = false;
  sipPush.setContactStatusListener(null);
}

/** The tests' reset: stopped, and no check and no sweep remembered as running. */
export function resetZombieGuardForTests(): void {
  stopZombieGuard();
  checking.clear();
  sweeping = false;
}
