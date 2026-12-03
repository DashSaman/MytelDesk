import React, { createContext, useContext, type ReactNode } from 'react';
import type { WebRtcConfig } from '../hooks/useWebPhone';
import type { WebRtcNotice, WebRtcProvisioning } from '../lib/webrtcConfig';
import type { WebPhoneStatus, IncomingCallInfo, MicrophoneProblemInfo } from '../lib/webPhone';
import type { CallStats } from '../lib/callStats';

export interface WebPhoneContextValue {
  config: WebRtcConfig | null;
  configLoading: boolean;
  configError: string | null;
  status: WebPhoneStatus;
  callStatus: string;
  callDuration: string;
  logs: Array<{ message: string; type: 'info' | 'success' | 'warn' | 'error'; time: string }>;
  incomingCall: IncomingCallInfo | null;
  activeCallRemoteNumber: string;
  activeCallRemoteName: string;
  dialNumber: string;
  setDialNumber: React.Dispatch<React.SetStateAction<string>>;
  lastDialedNumber: string;
  canConnect: boolean;
  isConnected: boolean;
  hasActiveCall: boolean;
  isCallAnswered: boolean;
  isOutgoingRinging: boolean;
  /** Why the browser handed over no microphone for the last call attempt; null when none did. */
  microphoneProblem: MicrophoneProblemInfo | null;
  /** Why the browser phone cannot be used right now; null when it can. */
  notice: WebRtcNotice | null;
  /** False while the server says this extension cannot carry WebRTC media. */
  webrtcReady: boolean;
  /** The server's provisioning outcome for this extension. */
  provisioning: WebRtcProvisioning;
  connect: () => Promise<void>;
  disconnect: (reason?: string) => void;
  makeCall: () => void;
  hangup: () => void;
  addDigit: (digit: string) => void;
  /** Sends a single in-call tone without changing the next number to dial. */
  sendDtmf: (digit: string) => void;
  clearNumber: () => void;
  backspace: () => void;
  clearLogs: () => void;
  clearMicrophoneProblem: () => void;
  refetchConfig: () => Promise<void>;
  remoteAudioRef: React.RefObject<HTMLAudioElement>;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  isMuted: boolean;
  toggleMute: () => void;
  isOnHold: boolean;
  toggleHold: () => void;
  transfer: (destination: string) => Promise<void> | void;
  unlockRemoteAudio: () => void;
  /** Live WebRTC media quality for the active call (null when no inbound audio yet). */
  callStats: CallStats | null;
}

const WebPhoneContext = createContext<WebPhoneContextValue | null>(null);

export function WebPhoneProvider({
  value,
  children,
}: {
  value: WebPhoneContextValue;
  children: ReactNode;
}) {
  return (
    <WebPhoneContext.Provider value={value}>
      {children}
    </WebPhoneContext.Provider>
  );
}

export function useWebPhoneContext(): WebPhoneContextValue {
  const ctx = useContext(WebPhoneContext);
  if (!ctx) throw new Error('useWebPhoneContext must be used within WebPhoneProvider');
  return ctx;
}
