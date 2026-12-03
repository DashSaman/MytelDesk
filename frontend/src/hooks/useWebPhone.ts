import { useState, useCallback, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { WebPhone, type WebPhoneStatus, type WebPhoneCallbacks, type IncomingCallInfo, type MicrophoneProblemInfo } from '../lib/webPhone';
import { normalizeWebRtcConfig, registrationKey, type WebRtcConfig } from '../lib/webrtcConfig';
import { sameAudioTracks } from '../lib/audioPath';
import { bindPageUnload } from '../lib/pageUnload';
import type { CallStats } from '../lib/callStats';
import { fetchWithAuth } from '../auth';

/** Milliseconds between two quiet refreshes of the WebRTC config (the registration identity can move). */
const CONFIG_REFRESH_MS = 30000;

/** A quiet refresh that has not answered by then is abandoned: below the refresh interval,
 *  so one unanswered request never holds the timer past the next tick (a browser's own
 *  timeout can take minutes). */
const QUIET_REFRESH_TIMEOUT_MS = 20000;

/** The refresh interval in use. The browser suite shortens it through
 *  `window.__MYTELDESK_WEBRTC_REFRESH_MS__`, set before the page loads; anything but a
 *  positive finite number keeps the product's interval. */
function configRefreshMs(): number {
  const override = (window as unknown as { __MYTELDESK_WEBRTC_REFRESH_MS__?: unknown })
    .__MYTELDESK_WEBRTC_REFRESH_MS__;
  return typeof override === 'number' && Number.isFinite(override) && override > 0 ? override : CONFIG_REFRESH_MS;
}

// Minimal valid silent WAV (8-bit mono 8 kHz, ~100 samples) — used to unlock audio
// elements on mobile before any async operations break the user-gesture chain
// (iOS Safari autoplay policy). Must contain actual samples: a 0-sample data chunk
// decodes on Chrome/Safari but Firefox rejects it (NS_ERROR_DOM_MEDIA_METADATA_ERR),
// which left the audio element un-primed and the dialing/ringback tone silent.
const SILENT_WAV = 'data:audio/wav;base64,UklGRogAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YWQAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA';

export type { WebRtcConfig };

export function useWebPhone() {
  const { i18n } = useTranslation();
  const [config, setConfig] = useState<WebRtcConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(true);
  const [configError, setConfigError] = useState<string | null>(null);
  const [status, setStatus] = useState<WebPhoneStatus>('disconnected');
  const [callStatus, setCallStatus] = useState('');
  // Why the browser handed over no microphone for the last call attempt; null once a new one starts.
  const [microphoneProblem, setMicrophoneProblem] = useState<MicrophoneProblemInfo | null>(null);
  const [callDuration, setCallDuration] = useState('');
  const [logs, setLogs] = useState<Array<{ message: string; type: 'info' | 'success' | 'warn' | 'error'; time: string }>>([]);
  const [incomingCall, setIncomingCall] = useState<IncomingCallInfo | null>(null);
  const [activeCallRemoteNumber, setActiveCallRemoteNumber] = useState('');
  const [activeCallRemoteName, setActiveCallRemoteName] = useState('');
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [isMuted, setIsMuted] = useState(false);
  const [isOnHold, setIsOnHold] = useState(false);
  const [callStats, setCallStats] = useState<CallStats | null>(null);
  const [dialNumber, setDialNumber] = useState('');
  const [lastDialedNumber, setLastDialedNumber] = useState<string>(
    () => localStorage.getItem('softphone_last_number') ?? ''
  );
  const phoneRef = useRef<WebPhone | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement>(null);
  const dialingRef = useRef<HTMLAudioElement | null>(null);
  const hasActiveCallRef = useRef(false);
  const audioUnlockedRef = useRef(false);
  // Tracks the current status synchronously so connect() can guard against
  // interrupting a SIP.js transport reconnect that's already in progress.
  const statusRef = useRef<WebPhoneStatus>('disconnected');
  // The registration the phone in phoneRef registered with (registrationKey of its config).
  // The server may move this browser to another one (the main endpoint to its companion),
  // which a refreshed config reports as another key.
  const registrationKeyRef = useRef('');
  // The config in use, readable from the async fetch without it depending on the state.
  const configRef = useRef<WebRtcConfig | null>(null);
  // True while a quiet refresh is running: the timer must not start a second one.
  const quietRefreshInFlightRef = useRef(false);

  const addLog = useCallback((message: string, type: 'info' | 'success' | 'warn' | 'error') => {
    setLogs((prev) => [...prev.slice(-99), { message, type, time: new Date().toLocaleTimeString() }]);
  }, []);

  /**
   * The remote audio the phone reports. The phone reports it twice in a call (the early media,
   * then again around the same track once answered): the second report is not a new stream
   * when the audio track is the same (sameAudioTracks), so the audio element keeps its source
   * and the sound is not cut at the start of the call.
   */
  const acceptRemoteStream = useCallback((stream: MediaStream) => {
    setRemoteStream((current) => (sameAudioTracks(current, stream) ? current : stream));
  }, []);

  /** Reads `GET /api/webrtc/config`. The full refresh (the start-up fetch, the retry button)
   *  raises the loading flag and shows a failure. The quiet refresh (`{ quiet: true }`, from
   *  the timer below) disturbs nothing: no loading flag, and a failure is one warn line. */
  const fetchConfig = useCallback(async (opts?: { quiet?: boolean }) => {
    const quiet = opts?.quiet === true;
    // A quiet refresh is abandoned when it has not answered in time, so it never holds the timer.
    const controller = quiet ? new AbortController() : null;
    let abandonTimer: ReturnType<typeof setTimeout> | undefined;
    if (controller) {
      quietRefreshInFlightRef.current = true;
      abandonTimer = setTimeout(() => controller.abort(), QUIET_REFRESH_TIMEOUT_MS);
    } else {
      setConfigLoading(true);
      setConfigError(null);
    }
    try {
      const res = await fetchWithAuth('/api/webrtc/config', controller ? { signal: controller.signal } : undefined);
      if (!res.ok) throw new Error('Failed to load WebRTC config');
      const next = normalizeWebRtcConfig(await res.json());
      // An answer equal to the one in use changes nothing: the config keeps its identity,
      // so the notice chip and App.tsx's auto-connect effect are not woken up for nothing.
      const changed = JSON.stringify(configRef.current) !== JSON.stringify(next);
      // A phone with a live call is never touched.
      const phone = phoneRef.current;
      const idlePhone = phone && !phone.hasActiveCall ? phone : null;
      // The server moved this idle phone to another registration (its key differs from the
      // one it registered with). An answer that cannot register is never a move.
      const key = registrationKey(next);
      const moved = !!idlePhone && changed && next.webrtcReady && key !== '' && key !== registrationKeyRef.current;
      if (changed) {
        // Stored before any disconnect below: the disconnect reports `disconnected`, which
        // wakes App.tsx's effect ("Auto-connect softphone when logged in and config is
        // ready"), and that effect registers with the config the hook holds by then.
        setConfig(next);
        configRef.current = next;
      }
      // A refresh that answers "not ready" never leaves a registered phone behind.
      if (!next.webrtcReady && idlePhone) {
        idlePhone.disconnect('webrtc-not-ready');
        phoneRef.current = null;
      }
      if (moved && idlePhone) {
        idlePhone.disconnect('identity-changed');
        phoneRef.current = null;
        registrationKeyRef.current = '';
        // The log is otherwise English; this line is what the agent reads.
        addLog(i18n.t('softphone.webrtc.identityChanged'), 'info');
      }
      // One info line per fetch that reports a provisioning; a quiet refresh can only
      // report a new one when its answer changed. The log is otherwise English; this line
      // is what the agent reads, so it carries the localized text.
      if (next.provisioning === 'provisioned' && (!quiet || changed)) {
        addLog(i18n.t('softphone.webrtc.readyNow'), 'info');
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : 'Failed to load config';
      if (quiet) {
        // One warn line and nothing else: no error state, the config in use stays.
        addLog(controller?.signal.aborted ? 'WebRTC config refresh timed out' : `WebRTC config refresh failed: ${message}`, 'warn');
        return;
      }
      setConfigError(message);
      setConfig(null);
      configRef.current = null;
    } finally {
      if (abandonTimer) clearTimeout(abandonTimer);
      if (quiet) quietRefreshInFlightRef.current = false;
      else setConfigLoading(false);
    }
  }, [addLog, i18n]);

  useEffect(() => {
    fetchConfig();
  }, [fetchConfig]);

  // Unlock audio on first user gesture so ringtone/dialing sounds work on mobile.
  // Mobile browsers block programmatic audio until the page has had a user-activated
  // audio play (iOS Safari autoplay policy).
  useEffect(() => {
    const unlock = () => {
      if (audioUnlockedRef.current) return;
      audioUnlockedRef.current = true;
      const a = new Audio(SILENT_WAV);
      a.play().catch(() => {});
      // Pre-load sound files so they're ready when needed
      const preRingtone = new Audio(import.meta.env.BASE_URL + 'sounds/ringtone.wav');
      preRingtone.load();
      const preDialing = new Audio(import.meta.env.BASE_URL + 'sounds/dialing.wav');
      preDialing.load();
    };
    document.addEventListener('click', unlock, { once: true });
    document.addEventListener('touchstart', unlock, { once: true });
    return () => {
      document.removeEventListener('click', unlock);
      document.removeEventListener('touchstart', unlock);
    };
  }, []);

  // Keep statusRef in sync so connect() can read the current status synchronously
  // without stale-closure issues (statusRef is updated before App.tsx effects run).
  useEffect(() => { statusRef.current = status; }, [status]);

  // CRM contact lookup: generation counter guards async name updates against
  // landing on a later call; resolvedNameRef carries the name across accept()
  // (whose closure captured the original SIP display name).
  const callSeqRef = useRef(0);
  const resolvedNameRef = useRef('');

  const lookupContact = useCallback(async (number: string): Promise<string | null> => {
    const digits = number.replace(/\D/g, '');
    if (digits.length <= 5) return null; // internal extensions are never in the CRM
    try {
      const res = await fetchWithAuth(`/api/crm/contact?phone=${encodeURIComponent(number)}`);
      if (!res.ok) return null;
      const data = await res.json();
      return data?.name || null;
    } catch {
      return null;
    }
  }, []);

  const callbacks: WebPhoneCallbacks = {
    onStatus: setStatus,
    onLog: addLog,
    onCallStatus: setCallStatus,
    onCallDuration: setCallDuration,
    onRegistered: () => setStatus('connected'),
    onUnregistered: () => setStatus('disconnected'),
    onLocalStream: setLocalStream,
    onMutedChange: setIsMuted,
    onMicrophoneProblem: (kind, detail) => setMicrophoneProblem({ kind, detail }),
    onIncomingCall: (info) => {
      const seq = ++callSeqRef.current;
      resolvedNameRef.current = '';
      // Resolve the caller's CRM name while ringing (one retry: the server may
      // still be fetching on a cold cache). Applies to the ringing screen and,
      // if the call was already answered, the in-call screen.
      (async () => {
        let name = await lookupContact(info.callerNumber);
        if (!name && seq === callSeqRef.current) {
          await new Promise((r) => setTimeout(r, 2000));
          if (seq !== callSeqRef.current) return;
          name = await lookupContact(info.callerNumber);
        }
        if (name && seq === callSeqRef.current) {
          resolvedNameRef.current = name;
          setIncomingCall((prev) => (prev ? { ...prev, callerName: name } : prev));
          setActiveCallRemoteName(name);
        }
      })();
      setIncomingCall({
        callerNumber: info.callerNumber,
        callerName: info.callerName,
        accept: () => {
          setActiveCallRemoteNumber(info.callerNumber);
          setActiveCallRemoteName(resolvedNameRef.current || info.callerName || '');
          setIncomingCall(null);
          const phone = phoneRef.current;
          if (phone) phone.acceptIncomingCall(acceptRemoteStream);
        },
        reject: () => {
          setIncomingCall(null);
          phoneRef.current?.rejectIncomingCall();
          info.reject();
        },
      });
    },
    onIncomingCallEnded: () => setIncomingCall(null),
  };

  const connect = useCallback(async (opts?: { force?: boolean }) => {
    if (!config?.server?.trim() || !config?.extension?.trim() || !config?.extension_secret?.trim()) {
      addLog('Set PBX server (admin), extension and extension secret first', 'error');
      return;
    }
    // Readiness gate: every caller (App.tsx's auto-connect effect, the header's reconnect,
    // the service-worker handlers with `force`) comes through here, so no registration can
    // start while the server says this extension cannot carry WebRTC media.
    if (!config.webrtcReady) {
      addLog('Browser calls are unavailable for this extension yet', 'warn');
      return;
    }
    // Guard: if the existing WebPhone is already mid-reconnect (status = 'connecting'),
    // don't interrupt it. onDisconnect sets 'connecting' so this hook's callers
    // (App.tsx's auto-reconnect effect) don't race with SIP.js's transport reconnect.
    //
    // A forced connect bypasses the guard and always ends with a brand-new REGISTER. It is
    // used when the user taps an incoming-call notification: after the page was
    // backgrounded or frozen the SIP WebSocket may be dead while the status still reads
    // 'connecting' or 'connected' (JS was frozen, so SIP.js never saw the close), and only
    // a fresh transport lets the INVITE reach us.
    if (!opts?.force && statusRef.current === 'connecting' && phoneRef.current) return;
    if (phoneRef.current) {
      phoneRef.current.disconnect('connect-replace');
      phoneRef.current = null;
    }
    const phone = new WebPhone(callbacks);
    phoneRef.current = phone;
    // The new phone sets 'connecting' synchronously inside connect(); recording it at once
    // lets the guard above absorb a second connect() that arrives in the same commit.
    statusRef.current = 'connecting';
    setRemoteStream(null);
    setLogs((prev) => [...prev, { message: 'Connecting...', type: 'info', time: new Date().toLocaleTimeString() }]);
    // Remembered right before the REGISTER goes out: a refreshed config that names
    // another registration (registrationKey) moves this phone to it.
    registrationKeyRef.current = registrationKey(config);
    await phone.connect(config.server, config.extension, config.extension_secret, { iceServers: config.iceServers });
  }, [config, addLog]);

  // Auto-connect lives in App.tsx only ("Auto-connect softphone when logged in and config is
  // ready"): a second, once-only connect here raced it and replaced the first WebSocket mid-handshake.

  const disconnect = useCallback((reason: string = 'manual') => {
    if (phoneRef.current) {
      phoneRef.current.disconnect(reason);
      phoneRef.current = null;
    }
    registrationKeyRef.current = '';
    setStatus('disconnected');
    setCallStatus('');
    setCallDuration('');
    setIncomingCall(null);
    setRemoteStream(null);
  }, []);

  const makeCall = useCallback(() => {
    const phone = phoneRef.current;
    if (!phone) return;
    const target = dialNumber.trim() || lastDialedNumber;
    if (!target) return;
    // A new attempt reports its own outcome; an earlier refusal does not stand for it.
    setMicrophoneProblem(null);
    if (target !== lastDialedNumber) {
      setLastDialedNumber(target);
      localStorage.setItem('softphone_last_number', target);
    }
    // Resolve the dialed number's CRM name for the in-call screen.
    const seq = ++callSeqRef.current;
    setActiveCallRemoteNumber(target);
    setActiveCallRemoteName('');
    lookupContact(target).then((name) => {
      if (name && seq === callSeqRef.current) setActiveCallRemoteName(name);
    });
    phone.makeCall(target, acceptRemoteStream);
  }, [dialNumber, lastDialedNumber, lookupContact, acceptRemoteStream]);

  const hangup = useCallback(() => {
    phoneRef.current?.hangup();
    setRemoteStream(null);
    setLocalStream(null);
    setIsMuted(false);
  }, []);

  const toggleMute = useCallback(() => {
    phoneRef.current?.toggleMute();
  }, []);

  const holdMutedRef = useRef(false);

  const toggleHold = useCallback(async () => {
    const phone = phoneRef.current;
    if (!phone?.hasActiveCall) return;
    const next = !isOnHold;

    // Local mic: mute when putting on hold, restore when resuming (SIP hold is sendonly; this is extra)
    if (next) {
      holdMutedRef.current = !isMuted;
      if (!isMuted) phone.toggleMute();
    } else {
      if (holdMutedRef.current && isMuted) phone.toggleMute();
      holdMutedRef.current = false;
    }

    try {
      if (next) await phone.hold();
      else await phone.unhold();
      setIsOnHold(next);
    } catch {
      addLog('Hold action failed', 'error');
    }
  }, [isMuted, isOnHold, addLog]);

  const addDigit = useCallback((digit: string) => {
    setDialNumber((prev) => prev + digit);
  }, []);

  const sendDtmf = useCallback((digit: string) => {
    phoneRef.current?.sendDTMF(digit);
  }, []);

  const clearNumber = useCallback(() => setDialNumber(''), []);

  const backspace = useCallback(() => {
    setDialNumber((prev) => prev.slice(0, -1));
  }, []);

  const clearLogs = useCallback(() => setLogs([]), []);

  const clearMicrophoneProblem = useCallback(() => setMicrophoneProblem(null), []);

  const transfer = useCallback(async (destination: string) => {
    const dest = destination.trim();
    if (!dest) return;
    try {
      await phoneRef.current?.refer(dest);
      addLog(`Transfer to ${dest} sent`, 'success');
    } catch {
      addLog('Transfer failed', 'error');
    }
  }, [addLog]);

  // Called synchronously in the Answer button click handler (before any awaits) to
  // unlock the remote audio element under iOS Safari's autoplay/user-gesture policy.
  // Without this, play() called later (after SIP/WebRTC negotiation awaits) is blocked.
  const unlockRemoteAudio = useCallback(() => {
    const audio = remoteAudioRef.current;
    if (!audio) return;
    audio.src = SILENT_WAV;
    audio.play()
      .then(() => {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      })
      .catch(() => {
        audio.removeAttribute('src');
      });
  }, []);

  useEffect(() => {
    if (remoteStream && remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = remoteStream;
      remoteAudioRef.current.play().catch(() => {});
    }
  }, [remoteStream]);

  // Incoming-call ringtone is handled by the AudioContext oscillator in App.tsx.

  const isOutgoingRinging =
    callStatus.startsWith('Calling ') || callStatus === 'Ringing...';

  // Outgoing call: play ringtone.wav as local ringback until the carrier sends
  // early media (183 with SDP). When remoteStream is set, the cleanup here stops
  // the local audio and the carrier ringback plays through remoteAudioRef.
  useEffect(() => {
    if (isOutgoingRinging && !remoteStream) {
      const audio = new Audio(import.meta.env.BASE_URL + 'sounds/dialing.wav');
      audio.loop = true;
      dialingRef.current = audio;
      audio.play().catch(() => {});
      return () => {
        audio.pause();
        audio.currentTime = 0;
        dialingRef.current = null;
      };
    }
    // Early media arrived — stop local dialing tone so carrier ringback is heard.
    if (dialingRef.current) {
      dialingRef.current.pause();
      dialingRef.current.currentTime = 0;
      dialingRef.current = null;
    }
  }, [isOutgoingRinging, remoteStream]);

  useEffect(() => {
    return () => {
      phoneRef.current?.disconnect('hook-unmount');
      phoneRef.current = null;
      registrationKeyRef.current = '';
      dialingRef.current?.pause();
    };
  }, []);

  // WEBRTC-08: a page that goes away hangs its call up (BYE/CANCEL leave before the socket
  // closes). A hidden or backgrounded tab keeps its call: only the page-unload events act.
  useEffect(() => {
    // The adapter reads phoneRef when the event fires, not when the effect runs; nulling the
    // ref makes the second of the two events (both fire for one navigation) a no-op. The
    // returned uninstaller is the effect's cleanup, so the listeners go when the hook does.
    return bindPageUnload(window, {
      disconnect: (reason: string) => {
        phoneRef.current?.disconnect(reason);
        phoneRef.current = null;
      },
    });
  }, []);

  const canConnect =
    !configLoading &&
    !!config?.webrtcReady &&
    !!config?.server?.trim() &&
    !!config?.extension?.trim() &&
    !!config?.extension_secret?.trim();
  const isConnected = status === 'connected';
  // `Error` is the microphone's verdict on a call that never started: there is no call.
  const hasActiveCall =
    !!incomingCall || (callStatus !== '' && callStatus !== 'Call error' && callStatus !== 'Error');
  const isCallAnswered =
    callStatus === 'In call' || callStatus.startsWith('In call with ');

  // The server may move this browser to another registration without being asked: a desk
  // phone registers on the number and the browser is given the companion endpoint. A quiet
  // refresh of the config notices that without a page reload. Only while the phone can
  // connect, only while the page is visible, never while a call is live or ringing, and
  // never two at a time.
  useEffect(() => {
    if (!canConnect) return;
    const id = setInterval(() => {
      if (quietRefreshInFlightRef.current) return;
      const idle = !phoneRef.current?.hasActiveCall && !incomingCall;
      if (document.visibilityState !== 'visible' || !idle) return;
      void fetchConfig({ quiet: true });
    }, configRefreshMs());
    return () => clearInterval(id);
  }, [canConnect, incomingCall, fetchConfig]);

  // When call is answered, clear incoming call state so we show in-call view
  useEffect(() => {
    if (isCallAnswered) setIncomingCall(null);
  }, [isCallAnswered]);

  // Poll live WebRTC media quality (MOS / jitter / loss / latency) while answered,
  // so the softphone can show a signal-strength read-out during the call.
  useEffect(() => {
    if (!isCallAnswered) { setCallStats(null); return; }
    let cancelled = false;
    const sample = async () => {
      const s = (await phoneRef.current?.getStats()) ?? null;
      if (!cancelled) setCallStats(s);
    };
    sample();
    const id = setInterval(sample, 2000);
    return () => { cancelled = true; clearInterval(id); };
  }, [isCallAnswered]);

  // Clear active-call display and dial number when call ends
  useEffect(() => {
    if (!hasActiveCall) {
      callSeqRef.current++; // invalidate any in-flight CRM name lookup
      resolvedNameRef.current = '';
      setActiveCallRemoteNumber('');
      setActiveCallRemoteName('');
      setDialNumber('');
      setRemoteStream(null);
      setLocalStream(null);
      setIsMuted(false);
      setIsOnHold(false);
      holdMutedRef.current = false;
    }
  }, [hasActiveCall]);

  // Call ended: play hangup once when we had a call and now we don't
  useEffect(() => {
    const hadCall = hasActiveCallRef.current;
    hasActiveCallRef.current = hasActiveCall;
    if (hadCall && !hasActiveCall) {
      const audio = new Audio(import.meta.env.BASE_URL + 'sounds/hangup.wav');
      audio.play().catch(() => {});
    }
  }, [hasActiveCall]);

  return {
    config,
    configLoading,
    configError,
    status,
    callStatus,
    callDuration,
    logs,
    incomingCall,
    activeCallRemoteNumber,
    activeCallRemoteName,
    dialNumber,
    setDialNumber,
    lastDialedNumber,
    canConnect,
    isConnected,
    hasActiveCall,
    isCallAnswered,
    isOutgoingRinging,
    microphoneProblem,
    notice: config?.notice ?? null,
    webrtcReady: config?.webrtcReady ?? false,
    provisioning: config?.provisioning ?? 'unknown',
    connect,
    disconnect,
    makeCall,
    hangup,
    addDigit,
    sendDtmf,
    clearNumber,
    backspace,
    clearLogs,
    clearMicrophoneProblem,
    transfer,
    refetchConfig: fetchConfig,
    remoteAudioRef,
    localStream,
    remoteStream,
    isMuted,
    toggleMute,
    isOnHold,
    toggleHold,
    unlockRemoteAudio,
    callStats,
  };
}
