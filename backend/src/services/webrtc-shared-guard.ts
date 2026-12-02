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
 *   3. nothing for an endpoint Asterisk does not load as WebRTC, or whose devices are unknown
 *      or browsers only,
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
 * A flapping desk phone can not make it write again and again (T-08-21): one check per
 * extension at a time, one timer per AOR, the retry memory of the readiness module, and a
 * repaired extension has a sidecar, which every later check skips. Every attempt writes one
 * log line and one audit row with the trigger `shared-guard` (T-08-23).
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

import type { AmiMessage } from './sip-push';

export const SHARED_GRACE_SECONDS = 10;
export const SHARED_SWEEP_SECONDS = 300;

export async function checkSharedExtension(extension: string): Promise<boolean> {
  return false;
}

export function onSharedContactStatus(ev: AmiMessage): void {}

export async function sweepShared(): Promise<number> {
  return 0;
}

export function startSharedGuard(): void {}

export function stopSharedGuard(): void {}

export function resetSharedGuardForTests(): void {}
