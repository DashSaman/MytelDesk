import { useState, useCallback, useRef, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { WebPhone, type WebPhoneStatus, type WebPhoneCallbacks, type IncomingCallInfo } from '../lib/webPhone';
import { normalizeWebRtcConfig, type WebRtcConfig } from '../lib/webrtcConfig';
import { bindPageUnload } from '../lib/pageUnload';
import type { CallStats } from '../lib/callStats';
import { fetchWithAuth } from '../auth';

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

  const addLog = useCallback((message: string, type: 'info' | 'success' | 'warn' | 'error') => {
    setLogs((prev) => [...prev.slice(-99), { message, type, time: new Date().toLocaleTimeString() }]);
  }, []);

  const fetchConfig = useCallback(async () => {
    setConfigLoading(true);
    setConfigError(null);
    try {
      const res = await fetchWithAuth('/api/webrtc/config');
      if (!res.ok) throw new Error('Failed to load WebRTC config');
      const next = normalizeWebRtcConfig(await res.json());
      setConfig(next);
      // One info line per fetch that reports a provisioning. The log is otherwise English;
      // this line is what the agent reads, so it carries the localized text.
      if (next.provisioning === 'provisioned') addLog(i18n.t('softphone.webrtc.readyNow'), 'info');
      // A refresh that answers "not ready" never leaves a registered phone behind. A phone
      // with a live call is never touched.
      const phone = phoneRef.current;
      if (!next.webrtcReady && phone && !phone.hasActiveCall) {
        phone.disconnect('webrtc-not-ready');
        phoneRef.current = null;
      }
    } catch (e) {
      setConfigError(e instanceof Error ? e.message : 'Failed to load config');
      setConfig(null);
    } finally {
      setConfigLoading(false);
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
          if (phone) phone.acceptIncomingCall((stream) => setRemoteStream(stream));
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
    await phone.connect(config.server, config.extension, config.extension_secret, { iceServers: config.iceServers });
  }, [config, addLog]);

  // Auto-connect lives in App.tsx only ("Auto-connect softphone when logged in and config is
  // ready"): a second, once-only connect here raced it and replaced the first WebSocket mid-handshake.

  const disconnect = useCallback((reason: string = 'manual') => {
    if (phoneRef.current) {
      phoneRef.current.disconnect(reason);
      phoneRef.current = null;
    }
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
    phone.makeCall(target, (stream) => setRemoteStream(stream));
  }, [dialNumber, lastDialedNumber, lookupContact]);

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
  const hasActiveCall =
    !!incomingCall || (callStatus !== '' && callStatus !== 'Call error');
  const isCallAnswered =
    callStatus === 'In call' || callStatus.startsWith('In call with ');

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
