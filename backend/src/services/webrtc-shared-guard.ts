/**
 * WebRTC shared-extension guard: the repair of a shared extension without a browser.
 *
 * The live test of 2026-12-02 (Issabel 5, Asterisk 20.12.0) found an extension that was made
 * WebRTC-ready -- by a tier-1 run, or by the Issabel panel's own WebRTC option -- and later had
 * a desk phone or a mobile app registered on it: the config route answered `ready`, the browser
 * registered on the main endpoint, and Asterisk offered DTLS-SRTP to the desk phone, which can
 * not negotiate media any more. The config route repairs that (services/webrtc-readiness,
 * restoreSharedExtension), but only when a browser asks. This guard runs the same repair when
 * nobody asks.
 *
 * The invariant it keeps: an endpoint with a registered non-browser contact must not require
 * DTLS. A check (reconcileSharedExtension) reads the live state again and decides there; the
 * content of an event decides nothing:
 *   1. nothing in shadow mode or with automatic provisioning switched off (WEBRTC_AUTO_PROVISION),
 *   2. nothing for an extension that has a sidecar (the browser is on the companion already),
 *   3. nothing for an endpoint Asterisk does not load with DTLS media, or whose devices are
 *      unknown or browsers only. Whether the browser can use the endpoint decides nothing
 *      here: a desk phone is broken by the DTLS media alone, so an endpoint behind a
 *      non-WebSocket transport is repaired like a usable one,
 *   4. otherwise the plain profile is written back, and the browser gets the sidecar once
 *      Asterisk shows the endpoint plain.
 *
 * Triggers: every ContactStatus event of that AOR, SHARED_GRACE_SECONDS later (one registration
 * is a burst of events -- Created, Reachable, ... -- and a desk phone that reboots is
 * unreachable for a moment: the live state read later decides); and, as the safety net for an
 * event that never reached the Desk, a sweep every SHARED_SWEEP_SECONDS over the extensions of
 * the active Desk users (a sidecar is never an extension of a Desk user, and an extension that
 * has one is skipped anyway).
 *
 * A flapping desk phone can not make it write again and again: one check per extension at a
 * time, one timer per AOR, the retry memory of the readiness module, and a repaired extension
 * has a sidecar, which every later check skips. Every attempt writes one log line and one audit
 * row with the trigger `shared-guard`, so a repair nobody asked for from a page is on record.
 *
 * The reads go through the gateway's AMI client (services/sip-push), which core/lifespan
 * starts before this guard; the guard needs no call monitor. Without that client every read
 * answers "unknown", and nothing is repaired.
 *
 * It has no listener slot of its own: sip-push holds ONE ContactStatus listener, so
 * core/lifespan registers a dispatcher there that calls the zombie guard's onContactStatus and
 * this module's onSharedContactStatus. The zombie guard keeps its behaviour unchanged.
 *
 * Nothing runs at import time. This module imports the readiness module and the zombie guard's
 * pure helper only; neither imports this module.
 */

import { env } from '../core/config';
import { getLogger } from '../core/logger';
import { createTask } from '../core/py';
import { shadowMode } from '../core/shadow';
import * as dbm from '../db/db-manager';
import type { AmiMessage } from './sip-push';
import { reconcileSharedExtension } from './webrtc-readiness';
import { activeDeskExtensions } from './webrtc-zombie-guard';

const log = getLogger('services.webrtc_shared_guard');

// ---------------------------------------------------------------------------
// Constants and state
// ---------------------------------------------------------------------------

/**
 * Seconds between a ContactStatus event and the check of its AOR. One registration is a burst
 * of events (Created, Reachable, ...), so the burst collapses into one check; and a desk phone
 * that reboots is unreachable for a moment. The live state read later decides, never the event.
 */
export const SHARED_GRACE_SECONDS = 10;

/** Seconds between two sweeps over the extensions of the active Desk users. */
export const SHARED_SWEEP_SECONDS = 300;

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

/**
 * The PBX flavour the strict write needs: the PBX setting, else the environment -- the source
 * the config route hands ensureExtensionWebrtc (softphone.controller pbxSetting). A service
 * does not import a controller, so the rule is written out here.
 */
async function pbxFlavour(): Promise<string | null> {
  return (await dbm.getSetting('PBX', env('PBX', ''))) || process.env.PBX || null;
}

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

/**
 * One check of one extension: the repair when the live state calls for it, else nothing.
 * Answers true only when the browser was given the companion endpoint in this call -- false
 * when the guard is not running, in shadow mode, while a check of this extension is already
 * running, and when nothing was repaired. Never throws: a failed check must not take the
 * server down, and the next trigger checks again.
 */
export async function checkSharedExtension(extension: string): Promise<boolean> {
  const ext = String(extension ?? '').trim();
  if (!ext || !running || shadowMode()) return false;
  if (checking.has(ext)) return false;
  checking.add(ext);
  try {
    const { repaired } = await reconcileSharedExtension(ext, await pbxFlavour());
    return repaired;
  } catch (e) {
    log.error('shared guard: check of extension %s failed: %s', ext, e);
    return false;
  } finally {
    checking.delete(ext);
  }
}

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

/**
 * A ContactStatus event of the gateway's AMI client: the AOR is checked once the grace period
 * is over. One timer per AOR, so a burst of events (or a flapping contact) can not postpone
 * the check forever. The event's content decides nothing -- the check reads the live state
 * itself.
 */
export function onSharedContactStatus(ev: AmiMessage): void {
  const aor = String(ev.AOR || ev.EndpointName || '').trim();
  if (!aor || !running) return;
  if (grace.has(aor)) return;
  const timer = setTimeout(() => {
    grace.delete(aor);
    createTask(checkSharedExtension(aor));
  }, SHARED_GRACE_SECONDS * 1000);
  unrefTimer(timer);
  grace.set(aor, timer);
}

// ---------------------------------------------------------------------------
// The sweep (the safety net for an event that never reached the Desk)
// ---------------------------------------------------------------------------

/**
 * The users' pass: check every extension of an active Desk user, one after the other, and
 * answer how many were repaired. A sidecar (services/webrtc-sidecar) is never an extension of
 * a Desk user, so there is no other pass. One sweep at a time: a second call while one runs
 * answers 0 at once. A failed user read is logged and changes nothing.
 */
export async function sweepShared(): Promise<number> {
  if (!running || shadowMode()) return 0;
  if (sweeping) return 0;
  sweeping = true;
  try {
    const users = await dbm.getAllUsers();
    let repaired = 0;
    for (const extension of activeDeskExtensions(users)) {
      if (await checkSharedExtension(extension)) repaired += 1;
    }
    return repaired;
  } catch (e) {
    log.error('shared guard: sweep failed: %s', e);
    return 0;
  } finally {
    sweeping = false;
  }
}

// ---------------------------------------------------------------------------
// Start and stop
// ---------------------------------------------------------------------------

/**
 * Start the guard: it acts on the ContactStatus events from now on (through the dispatcher
 * core/lifespan registers) and sweeps the active Desk users' extensions every
 * SHARED_SWEEP_SECONDS. It needs no call monitor, only the gateway's AMI client, which
 * core/lifespan starts before it.
 */
export function startSharedGuard(): void {
  if (running) return;
  running = true;
  sweepTimer = setInterval(() => {
    if (running) createTask(sweepShared());
  }, SHARED_SWEEP_SECONDS * 1000);
  unrefTimer(sweepTimer);
  log.info('shared guard started (grace %ss, sweep every %ss)', SHARED_GRACE_SECONDS, SHARED_SWEEP_SECONDS);
}

/**
 * Stop the guard: pending checks and the sweep interval are dropped, and no event is acted on
 * any more. A check that is already reading Asterisk finishes on its own. Twice is harmless.
 */
export function stopSharedGuard(): void {
  for (const timer of grace.values()) clearTimeout(timer);
  grace.clear();
  if (sweepTimer !== null) {
    clearInterval(sweepTimer);
    sweepTimer = null;
  }
  running = false;
}

/** The tests' reset: stopped, and no check and no sweep remembered as running. */
export function resetSharedGuardForTests(): void {
  stopSharedGuard();
  checking.clear();
  sweeping = false;
}
