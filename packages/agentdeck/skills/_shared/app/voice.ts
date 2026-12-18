/**
 * Lightweight zero-dependency WebRTC P2P Mesh voice chat for AgentDeck mini-apps & games.
 *
 * Reuses the existing E2EE `room.ts` Relay signaling channel (no third-party SDK needed).
 * Designed for 2–8 player casual / party games with mute toggle, push-to-talk, speaking detection,
 * iOS Safari / WKWebView playback handling, and optional ephemeral TURN fallback.
 */

import { type GuestRoom, type HostRoom, ROOM_SIGNAL_TRANSPORT, type RoomSignalTransport } from './room';

const VOICE_CHANNEL = 'voice';
const DEFAULT_TURN_URL = 'https://agentdeck.xianqiao.wang/api/turn';
const DEFAULT_STUN_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
];

export type VoiceStatus = 'idle' | 'joining' | 'connected' | 'error';

export interface VoicePeer {
  readonly peerId: string;
  readonly muted: boolean;
  readonly speaking: boolean;
  readonly state: RTCPeerConnectionState;
}

export interface VoiceOptions {
  /** Custom STUN/TURN ICE servers. Merged with fetched TURN servers if `turnUrl` succeeds. */
  iceServers?: RTCIceServer[];
  /** Ephemeral TURN credential endpoint (returns `{ iceServers: RTCIceServer[] }`). Set `null` to disable. */
  turnUrl?: string | null;
  /** Start muted on join (useful for push-to-talk). Defaults to `false`. */
  muted?: boolean;
  /** RMS volume threshold (0–1) for `onSpeaking`. Defaults to `0.035`. */
  speakingThreshold?: number;
  /** Maximum simultaneous P2P voice peers to connect to. Defaults to `8`. */
  maxPeers?: number;
}

export interface VoiceRoom {
  readonly peerId: string;
  readonly status: VoiceStatus;
  readonly muted: boolean;
  readonly speaking: boolean;
  readonly peers: readonly VoicePeer[];
  /** Acquire microphone and join voice chat. Must be called inside a user gesture on iOS. */
  join: () => Promise<void>;
  /** Stop microphone and disconnect all voice peers while keeping the game room alive. */
  leave: () => void;
  /** Mute or unmute local microphone. */
  setMuted: (muted: boolean) => void;
  /** Toggle local mute state and return the new `muted` boolean. */
  toggleMuted: () => boolean;
  /** Push-to-talk helper: `true` unmutes while pressed, `false` mutes on release. */
  setPushToTalk: (active: boolean) => void;
  /** Subscribe to voice peer list updates (fires immediately with current list). */
  onPeers: (handler: (peers: readonly VoicePeer[]) => void) => () => void;
  /** Subscribe to speaking activity changes for both local and remote peers. */
  onSpeaking: (handler: (peerId: string, speaking: boolean) => void) => () => void;
  /** Subscribe to voice connection status changes (fires immediately with current status). */
  onStatus: (handler: (status: VoiceStatus, error?: Error) => void) => () => void;
  /** Leave voice and detach all listeners from the underlying room. */
  destroy: () => void;
}

type VoiceSignal =
  | { type: 'join'; muted: boolean }
  | { type: 'here'; muted: boolean }
  | { type: 'leave' }
  | { type: 'mute'; muted: boolean }
  | { type: 'offer'; sdp: RTCSessionDescriptionInit }
  | { type: 'answer'; sdp: RTCSessionDescriptionInit }
  | { type: 'ice'; candidate: RTCIceCandidateInit };

interface MeterEntry {
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  data: Uint8Array<ArrayBuffer>;
  speaking: boolean;
  lastActiveAt: number;
}

interface PeerEntry {
  peerId: string;
  pc: RTCPeerConnection;
  audio: HTMLAudioElement;
  pendingIce: RTCIceCandidateInit[];
  muted: boolean;
  speaking: boolean;
  state: RTCPeerConnectionState;
  restartedIce: boolean;
  stream: MediaStream | null;
}

type AnyRoom =
  HostRoom<never, never> | GuestRoom<never, never> | { readonly [ROOM_SIGNAL_TRANSPORT]: RoomSignalTransport };

const isVoiceSignal = (value: unknown): value is VoiceSignal =>
  Boolean(value && typeof value === 'object' && typeof (value as { type?: unknown }).type === 'string');

const fetchTurnServers = async (turnUrl: string): Promise<RTCIceServer[]> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(turnUrl, { signal: controller.signal });
    if (!res.ok) return [];
    const body = (await res.json()) as { iceServers?: unknown };
    if (!Array.isArray(body.iceServers)) return [];
    return body.iceServers.filter((entry): entry is RTCIceServer =>
      Boolean(entry && typeof entry === 'object' && 'urls' in (entry as Record<string, unknown>)),
    );
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
};

const computeRms = (analyser: AnalyserNode, buffer: Uint8Array<ArrayBuffer>): number => {
  analyser.getByteTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) {
    const centered = (buffer[i] - 128) / 128;
    sum += centered * centered;
  }
  return Math.sqrt(sum / buffer.length);
};

class WebRtcVoiceRoom implements VoiceRoom {
  readonly #transport: RoomSignalTransport;
  readonly #options: Required<Pick<VoiceOptions, 'speakingThreshold' | 'maxPeers'>> & {
    iceServers: RTCIceServer[];
    turnUrl: string | null;
  };

  status: VoiceStatus = 'idle';
  muted: boolean;
  speaking = false;

  #destroyed = false;
  #joinSession = 0;
  #localStream: MediaStream | null = null;
  #resolvedIceServers: RTCIceServer[] = DEFAULT_STUN_SERVERS;
  #audioCtx: AudioContext | null = null;
  #meterTimer: ReturnType<typeof setInterval> | null = null;
  #localMeter: MeterEntry | null = null;
  readonly #remoteMeters = new Map<string, MeterEntry>();
  readonly #peers = new Map<string, PeerEntry>();

  readonly #peerHandlers = new Set<(peers: readonly VoicePeer[]) => void>();
  readonly #speakingHandlers = new Set<(peerId: string, speaking: boolean) => void>();
  readonly #statusHandlers = new Set<(status: VoiceStatus, error?: Error) => void>();
  readonly #unsubSignal: () => void;

  constructor(transport: RoomSignalTransport, options: VoiceOptions = {}) {
    this.#transport = transport;
    this.muted = Boolean(options.muted);
    this.#options = {
      iceServers: options.iceServers?.length ? options.iceServers : DEFAULT_STUN_SERVERS,
      turnUrl: options.turnUrl === undefined ? DEFAULT_TURN_URL : options.turnUrl,
      speakingThreshold: options.speakingThreshold ?? 0.035,
      maxPeers: options.maxPeers ?? 8,
    };
    this.#unsubSignal = this.#transport.onSignal(VOICE_CHANNEL, (from, raw) => {
      if (!isVoiceSignal(raw)) return;
      void this.#handleSignal(from, raw);
    });
  }

  get peerId() {
    return this.#transport.peerId;
  }

  get peers(): readonly VoicePeer[] {
    return Array.from(this.#peers.values(), (p) => ({
      peerId: p.peerId,
      muted: p.muted,
      speaking: p.speaking,
      state: p.state,
    }));
  }

  #setStatus(next: VoiceStatus, error?: Error) {
    if (this.status === next && !error) return;
    this.status = next;
    for (const handler of this.#statusHandlers) handler(next, error);
  }

  #emitPeers() {
    const snapshot = this.peers;
    for (const handler of this.#peerHandlers) handler(snapshot);
  }

  #emitSpeaking(peerId: string, active: boolean) {
    for (const handler of this.#speakingHandlers) handler(peerId, active);
  }

  #ensureAudioContext(): AudioContext | null {
    if (this.#audioCtx) {
      if (this.#audioCtx.state === 'suspended') {
        void this.#audioCtx.resume().catch(() => {});
      }
      return this.#audioCtx;
    }
    const Ctx =
      typeof AudioContext !== 'undefined'
        ? AudioContext
        : (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return null;
    try {
      this.#audioCtx = new Ctx();
      if (this.#audioCtx.state === 'suspended') {
        void this.#audioCtx.resume().catch(() => {});
      }
      return this.#audioCtx;
    } catch {
      return null;
    }
  }

  #createMeter(stream: MediaStream): MeterEntry | null {
    const ctx = this.#ensureAudioContext();
    if (!ctx) return null;
    try {
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      return {
        source,
        analyser,
        data: new Uint8Array(new ArrayBuffer(analyser.fftSize)),
        speaking: false,
        lastActiveAt: 0,
      };
    } catch {
      return null;
    }
  }

  #disposeMeter(meter: MeterEntry | null) {
    if (!meter) return;
    try {
      meter.source.disconnect();
      meter.analyser.disconnect();
    } catch {
      // Ignore already-disconnected audio nodes.
    }
  }

  #startMeterLoop() {
    if (this.#meterTimer) return;
    const HOLD_MS = 260;
    this.#meterTimer = setInterval(() => {
      const now = Date.now();
      const threshold = this.#options.speakingThreshold;

      if (this.#localMeter) {
        const rms = this.muted ? 0 : computeRms(this.#localMeter.analyser, this.#localMeter.data);
        if (rms >= threshold) this.#localMeter.lastActiveAt = now;
        const nextSpeaking = !this.muted && now - this.#localMeter.lastActiveAt < HOLD_MS;
        if (nextSpeaking !== this.speaking) {
          this.speaking = nextSpeaking;
          this.#localMeter.speaking = nextSpeaking;
          this.#emitSpeaking(this.peerId, nextSpeaking);
        }
      }

      let peersChanged = false;
      for (const [peerId, meter] of this.#remoteMeters) {
        const entry = this.#peers.get(peerId);
        if (!entry) continue;
        const rms = entry.muted ? 0 : computeRms(meter.analyser, meter.data);
        if (rms >= threshold) meter.lastActiveAt = now;
        const nextSpeaking = !entry.muted && now - meter.lastActiveAt < HOLD_MS;
        if (nextSpeaking !== entry.speaking) {
          entry.speaking = nextSpeaking;
          meter.speaking = nextSpeaking;
          peersChanged = true;
          this.#emitSpeaking(peerId, nextSpeaking);
        }
      }
      if (peersChanged) this.#emitPeers();
    }, 120);
  }

  #stopMeterLoop() {
    if (this.#meterTimer) {
      clearInterval(this.#meterTimer);
      this.#meterTimer = null;
    }
    this.#disposeMeter(this.#localMeter);
    this.#localMeter = null;
    for (const meter of this.#remoteMeters.values()) this.#disposeMeter(meter);
    this.#remoteMeters.clear();
    if (this.speaking) {
      this.speaking = false;
      this.#emitSpeaking(this.peerId, false);
    }
  }

  #isOfferer(remotePeerId: string): boolean {
    return this.peerId < remotePeerId;
  }

  #send(signal: VoiceSignal, to?: string) {
    return this.#transport.sendSignal(VOICE_CHANNEL, signal, to);
  }

  async join(): Promise<void> {
    if (this.#destroyed) throw new Error('VoiceRoom has been destroyed');
    if (this.status === 'joining' || this.status === 'connected') return;

    const session = ++this.#joinSession;
    this.#setStatus('joining');
    // Unlock AudioContext synchronously within the user gesture for iOS Safari / WKWebView.
    this.#ensureAudioContext();

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Microphone API is unavailable in this browser context');
      }

      const [stream, turnServers] = await Promise.all([
        navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        }),
        this.#options.turnUrl ? fetchTurnServers(this.#options.turnUrl) : Promise.resolve([]),
      ]);

      if (this.#destroyed || this.#joinSession !== session) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }

      this.#localStream = stream;
      for (const track of stream.getAudioTracks()) {
        track.enabled = !this.muted;
      }
      this.#resolvedIceServers = [...this.#options.iceServers, ...turnServers];
      this.#localMeter = this.#createMeter(stream);
      this.#startMeterLoop();
      this.#setStatus('connected');

      await this.#send({ type: 'join', muted: this.muted });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.#setStatus('error', error);
      throw error;
    }
  }

  leave(): void {
    this.#joinSession += 1;
    const wasActive = this.status === 'connected' || this.status === 'joining';
    if (wasActive) {
      void this.#send({ type: 'leave' });
    }

    this.#stopMeterLoop();
    for (const peerId of Array.from(this.#peers.keys())) {
      this.#removePeer(peerId, false);
    }
    if (this.#localStream) {
      for (const track of this.#localStream.getTracks()) track.stop();
      this.#localStream = null;
    }
    this.#setStatus('idle');
    this.#emitPeers();
  }

  setMuted(muted: boolean): void {
    const next = Boolean(muted);
    if (this.muted === next) return;
    this.muted = next;
    if (this.#localStream) {
      for (const track of this.#localStream.getAudioTracks()) {
        track.enabled = !next;
      }
    }
    if (next && this.speaking) {
      this.speaking = false;
      this.#emitSpeaking(this.peerId, false);
    }
    if (this.status === 'connected') {
      void this.#send({ type: 'mute', muted: next });
    }
  }

  toggleMuted(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  setPushToTalk(active: boolean): void {
    this.setMuted(!active);
  }

  #getOrCreatePeer(remotePeerId: string, initialMuted = false): PeerEntry | null {
    const existing = this.#peers.get(remotePeerId);
    if (existing) return existing;
    if (!this.#localStream || this.#peers.size >= this.#options.maxPeers) return null;

    const pc = new RTCPeerConnection({ iceServers: this.#resolvedIceServers });
    const audio = document.createElement('audio');
    audio.autoplay = true;
    audio.setAttribute('playsinline', '');
    (audio as HTMLAudioElement & { playsInline?: boolean }).playsInline = true;

    const entry: PeerEntry = {
      peerId: remotePeerId,
      pc,
      audio,
      pendingIce: [],
      muted: initialMuted,
      speaking: false,
      state: pc.connectionState,
      restartedIce: false,
      stream: null,
    };
    this.#peers.set(remotePeerId, entry);

    for (const track of this.#localStream.getAudioTracks()) {
      pc.addTrack(track, this.#localStream);
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        void this.#send({ type: 'ice', candidate: event.candidate.toJSON() }, remotePeerId);
      }
    };

    pc.ontrack = (event) => {
      const stream = event.streams[0] || new MediaStream([event.track]);
      entry.stream = stream;
      audio.srcObject = stream;
      void audio.play().catch(() => {});

      const prevMeter = this.#remoteMeters.get(remotePeerId);
      if (prevMeter) this.#disposeMeter(prevMeter);
      const meter = this.#createMeter(stream);
      if (meter) this.#remoteMeters.set(remotePeerId, meter);
    };

    pc.onconnectionstatechange = () => {
      entry.state = pc.connectionState;
      this.#emitPeers();
      if (pc.connectionState === 'connected') {
        entry.restartedIce = false;
      } else if (pc.connectionState === 'failed' && !entry.restartedIce && this.#isOfferer(remotePeerId)) {
        entry.restartedIce = true;
        void this.#createAndSendOffer(entry, true);
      } else if (pc.connectionState === 'closed') {
        this.#removePeer(remotePeerId);
      }
    };

    this.#emitPeers();
    return entry;
  }

  #removePeer(remotePeerId: string, emit = true) {
    const entry = this.#peers.get(remotePeerId);
    if (!entry) return;
    this.#peers.delete(remotePeerId);

    const meter = this.#remoteMeters.get(remotePeerId);
    if (meter) {
      this.#disposeMeter(meter);
      this.#remoteMeters.delete(remotePeerId);
    }
    if (entry.speaking) {
      this.#emitSpeaking(remotePeerId, false);
    }

    try {
      entry.pc.onicecandidate = null;
      entry.pc.ontrack = null;
      entry.pc.onconnectionstatechange = null;
      entry.pc.close();
    } catch {
      // Ignore close errors.
    }
    entry.audio.srcObject = null;
    if (emit) this.#emitPeers();
  }

  async #createAndSendOffer(entry: PeerEntry, iceRestart = false) {
    try {
      const offer = await entry.pc.createOffer({ iceRestart });
      await entry.pc.setLocalDescription(offer);
      await this.#send({ type: 'offer', sdp: offer }, entry.peerId);
    } catch {
      // Peer may have disconnected mid-negotiation.
    }
  }

  async #flushPendingIce(entry: PeerEntry) {
    if (!entry.pc.remoteDescription || entry.pendingIce.length === 0) return;
    const queued = entry.pendingIce.splice(0);
    for (const candidate of queued) {
      try {
        await entry.pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale candidates.
      }
    }
  }

  async #handleSignal(from: string, signal: VoiceSignal) {
    if (this.status !== 'connected' || !this.#localStream) return;

    if (signal.type === 'join') {
      // Tear down any stale connection if the same peerId rejoined (e.g. after a page reload).
      if (this.#peers.has(from)) {
        this.#removePeer(from, false);
      }
      // Reply so the newcomer knows we are already in voice.
      await this.#send({ type: 'here', muted: this.muted }, from);
      const entry = this.#getOrCreatePeer(from, signal.muted);
      if (entry && this.#isOfferer(from)) {
        await this.#createAndSendOffer(entry);
      }
      return;
    }

    if (signal.type === 'here') {
      const entry = this.#getOrCreatePeer(from, signal.muted);
      if (entry && this.#isOfferer(from) && entry.pc.signalingState === 'stable' && !entry.pc.remoteDescription) {
        await this.#createAndSendOffer(entry);
      }
      return;
    }

    if (signal.type === 'leave') {
      this.#removePeer(from);
      return;
    }

    if (signal.type === 'mute') {
      const entry = this.#peers.get(from);
      if (!entry) return;
      entry.muted = Boolean(signal.muted);
      if (entry.muted && entry.speaking) {
        entry.speaking = false;
        this.#emitSpeaking(from, false);
      }
      this.#emitPeers();
      return;
    }

    if (signal.type === 'offer') {
      const entry = this.#getOrCreatePeer(from);
      if (!entry) return;
      try {
        await entry.pc.setRemoteDescription(signal.sdp);
        await this.#flushPendingIce(entry);
        const answer = await entry.pc.createAnswer();
        await entry.pc.setLocalDescription(answer);
        await this.#send({ type: 'answer', sdp: answer }, from);
      } catch {
        // Ignore negotiation race if peer dropped.
      }
      return;
    }

    if (signal.type === 'answer') {
      const entry = this.#peers.get(from);
      if (entry?.pc.signalingState !== 'have-local-offer') return;
      try {
        await entry.pc.setRemoteDescription(signal.sdp);
        await this.#flushPendingIce(entry);
      } catch {
        // Ignore stale answer.
      }
      return;
    }

    if (signal.type === 'ice') {
      const entry = this.#peers.get(from);
      if (!entry) return;
      if (entry.pc.remoteDescription) {
        try {
          await entry.pc.addIceCandidate(signal.candidate);
        } catch {
          // Ignore stale candidate.
        }
      } else {
        entry.pendingIce.push(signal.candidate);
      }
    }
  }

  onPeers(handler: (peers: readonly VoicePeer[]) => void) {
    this.#peerHandlers.add(handler);
    handler(this.peers);
    return () => {
      this.#peerHandlers.delete(handler);
    };
  }

  onSpeaking(handler: (peerId: string, speaking: boolean) => void) {
    this.#speakingHandlers.add(handler);
    return () => {
      this.#speakingHandlers.delete(handler);
    };
  }

  onStatus(handler: (status: VoiceStatus, error?: Error) => void) {
    this.#statusHandlers.add(handler);
    handler(this.status);
    return () => {
      this.#statusHandlers.delete(handler);
    };
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.leave();
    this.#unsubSignal();
    if (this.#audioCtx) {
      void this.#audioCtx.close().catch(() => {});
      this.#audioCtx = null;
    }
  }
}

/** Attach a WebRTC P2P Mesh voice channel to an existing `hostRoom` or `joinRoom` instance. */
export const createVoiceRoom = (room: AnyRoom, options?: VoiceOptions): VoiceRoom => {
  const transport = room[ROOM_SIGNAL_TRANSPORT];
  if (!transport) {
    throw new Error('Invalid room instance: missing AgentDeck signaling transport');
  }
  return new WebRtcVoiceRoom(transport, options);
};
