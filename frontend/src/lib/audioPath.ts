/**
 * Audio path helpers of the browser phone. Pure: nothing here touches the DOM at load, so the
 * node tests bundle and evaluate the module the way they do webrtcConfig.
 */

/**
 * True when two streams carry the same audio. The phone reports the remote stream twice in a
 * call: the early-media stream (ringback), then a second MediaStream around the very same track
 * once the call is answered. Attaching that second stream to the audio element cut the audio
 * for a moment at the start of every call (measured 2026-12-03), so the first one stays.
 * Tracks are compared by id: a renegotiation that keeps the track keeps the audio.
 */
export function sameAudioTracks(
  current: MediaStream | null | undefined,
  next: MediaStream | null | undefined
): boolean {
  if (!current || !next) return false;
  const before = current.getAudioTracks().map((track) => track.id).sort();
  const after = next.getAudioTracks().map((track) => track.id).sort();
  return before.length > 0 && before.length === after.length && before.every((id, i) => id === after[i]);
}

/** How often a level meter repaints. The audio graph itself is read every animation frame. */
export const LEVEL_PUBLISH_MS = 100;

/**
 * Whether a meter repaints with `nextPercent`: at most ten times a second, and only when the
 * bar would look different. Before, both meters set React state twice per animation frame and
 * re-rendered the whole phone panel up to 120 times a second, which on a weak computer competed
 * with the audio of the call itself.
 */
export function levelShouldPublish(
  lastPublishedAt: number,
  now: number,
  shownPercent: number,
  nextPercent: number
): boolean {
  if (now - lastPublishedAt < LEVEL_PUBLISH_MS) return false;
  return shownPercent !== nextPercent;
}
