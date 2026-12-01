/**
 * Page-unload teardown for the browser phone (WEBRTC-08).
 *
 * A tab closed in the middle of a call used to leave the call up in Asterisk: no BYE or
 * CANCEL left before the WebSocket died, so the channel stayed `Up` until it was hung up
 * by hand and the agent looked busy forever. `WebPhone.disconnect` already sends them
 * synchronously before `userAgent.stop()`, so the page only has to call it when the page
 * goes away.
 *
 * Pure and DOM-free: the `EventTarget` contract is named through this module's own
 * interfaces, so it bundles and runs under node.
 */

/** The reason `WebPhone.disconnect` logs for a teardown caused by the page going away. */
export const PAGE_UNLOAD_REASON = 'page-unload';

/** The two events that end the page. `visibilitychange` is deliberately absent: mobile
 *  browsers background a live call, and it must survive that. */
export const PAGE_UNLOAD_EVENTS: readonly string[] = ['pagehide', 'beforeunload'];

export interface PageUnloadTarget {
  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void;
}

export interface PageUnloadPhone {
  disconnect(reason: string): void;
}

/** Calls `phone.disconnect(PAGE_UNLOAD_REASON)` on every event in `PAGE_UNLOAD_EVENTS`.
 *  Returns the uninstaller that removes the same handler from the same events. */
export function bindPageUnload(target: PageUnloadTarget, phone: PageUnloadPhone): () => void {
  const handler = () => {
    phone.disconnect(PAGE_UNLOAD_REASON);
  };
  for (const type of PAGE_UNLOAD_EVENTS) target.addEventListener(type, handler);
  return () => {
    for (const type of PAGE_UNLOAD_EVENTS) target.removeEventListener(type, handler);
  };
}
