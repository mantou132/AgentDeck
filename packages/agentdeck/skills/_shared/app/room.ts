/**
 * Lightweight end-to-end encrypted multiplayer room over the AgentDeck Relay.
 *
 * Star topology: the host (`endpoint=1`) owns authoritative game/app state and can either
 * `broadcast(state)` to everyone or `sendTo(peerId, secret)` to one player (e.g. private cards).
 * Guests (`endpoint=2`) join with `room.code` (QR code or text) and `send(action)` to the host.
 */

const RELAY_URL = 'wss://api.xianqiao.wang/agentdeck/ws';

export type RoomStatus = 'connecting' | 'connected' | 'reconnecting' | 'closed';

/** @internal Shared E2EE signaling channel used by companion modules such as `voice.ts`. */
export const ROOM_SIGNAL_TRANSPORT: unique symbol = Symbol('agentdeck.room.signal');

/** @internal */
export interface RoomSignalTransport {
  readonly peerId: string;
  sendSignal: (channel: string, data: unknown, to?: string) => Promise<void>;
  onSignal: (channel: string, handler: (from: string, data: unknown) => void) => () => void;
}

export interface HostRoom<TOut = unknown, TIn = unknown> {
  readonly code: string;
  readonly peerId: string;
  readonly status: RoomStatus;
  broadcast: (data: TOut) => Promise<void>;
  sendTo: (peerId: string, data: TOut) => Promise<void>;
  onMessage: (handler: (peerId: string, data: TIn) => void) => () => void;
  onPeerJoin: (handler: (peerId: string) => void) => () => void;
  onStatus: (handler: (status: RoomStatus) => void) => () => void;
  close: () => void;
  readonly [ROOM_SIGNAL_TRANSPORT]: RoomSignalTransport;
}

export interface GuestRoom<TOut = unknown, TIn = unknown> {
  readonly code: string;
  readonly peerId: string;
  readonly status: RoomStatus;
  send: (data: TOut) => Promise<void>;
  onMessage: (handler: (data: TIn) => void) => () => void;
  onStatus: (handler: (status: RoomStatus) => void) => () => void;
  close: () => void;
  readonly [ROOM_SIGNAL_TRANSPORT]: RoomSignalTransport;
}

interface SealedPayload {
  iv: string;
  c: string;
}

type Envelope =
  | { t: 'present'; from: string }
  | { t: 'join'; from: string }
  | { t: 'data'; from: string; data: unknown }
  | { t: 'signal'; from: string; to?: string; channel: string; data: unknown };

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

const unb64url = (text: string) => {
  const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
};

const random = (length: number) => b64url(crypto.getRandomValues(new Uint8Array(length)));

const importKey = (raw: string) =>
  crypto.subtle.importKey('raw', unb64url(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);

const seal = async (key: CryptoKey, message: Envelope): Promise<SealedPayload> => {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(message));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data));
  return { iv: b64url(iv), c: b64url(sealed) };
};

const unseal = async (key: CryptoKey, payload: SealedPayload): Promise<Envelope> => {
  const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64url(payload.iv) }, key, unb64url(payload.c));
  return JSON.parse(new TextDecoder().decode(data)) as Envelope;
};

const getStablePeerId = (roomId: string, role: 'host' | 'guest') => {
  const storageKey = `agentdeck-room-peer:${role}:${roomId}`;
  try {
    const existing = localStorage.getItem(storageKey);
    if (existing) return existing;
    const id = `${role}-${random(9)}`;
    localStorage.setItem(storageKey, id);
    return id;
  } catch {
    return `${role}-${random(9)}`;
  }
};

const parseCode = (code: string): { roomId: string; rawKey: string } => {
  const trimmed = code.trim();
  const dot = trimmed.indexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) {
    throw new Error('Invalid room code');
  }
  return { roomId: trimmed.slice(0, dot), rawKey: trimmed.slice(dot + 1) };
};

class RelayRoom {
  readonly code: string;
  readonly peerId: string;
  status: RoomStatus = 'connecting';

  readonly #roomId: string;
  readonly #role: 'host' | 'guest';
  readonly #key: CryptoKey;
  #socket: WebSocket | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #delay = 1000;
  #sending: Promise<void> = Promise.resolve();
  #closed = false;

  readonly #statusHandlers = new Set<(status: RoomStatus) => void>();
  readonly #messageHandlers = new Set<(from: string, data: unknown) => void>();
  readonly #joinHandlers = new Set<(peerId: string) => void>();
  readonly #signalHandlers = new Map<string, Set<(from: string, data: unknown) => void>>();

  constructor(roomId: string, rawKey: string, key: CryptoKey, role: 'host' | 'guest', peerId?: string) {
    this.#roomId = roomId;
    this.#role = role;
    this.#key = key;
    this.code = `${roomId}.${rawKey}`;
    this.peerId = peerId || getStablePeerId(roomId, role);
    this.#connect();
  }

  #setStatus(next: RoomStatus) {
    if (this.status === next) return;
    this.status = next;
    for (const handler of this.#statusHandlers) handler(next);
  }

  #dispatchSignal(channel: string, from: string, data: unknown) {
    const handlers = this.#signalHandlers.get(channel);
    if (!handlers) return;
    for (const handler of handlers) handler(from, data);
  }

  #connect() {
    if (this.#closed) return;
    const url = new URL(RELAY_URL);
    url.searchParams.set('id', `app_${this.#roomId}`);
    url.searchParams.set('endpoint', this.#role === 'host' ? '1' : '2');
    url.searchParams.set('device_id', this.peerId);
    const socket = new WebSocket(url);
    this.#socket = socket;

    let queue = Promise.resolve();
    socket.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let frame: { type?: string; payload?: SealedPayload };
      try {
        frame = JSON.parse(event.data);
      } catch {
        return;
      }
      queue = queue.then(() => (this.#socket === socket ? this.#handle(frame) : undefined));
    };

    socket.onclose = () => {
      if (this.#socket !== socket || this.#closed) return;
      this.#setStatus('reconnecting');
      this.#reconnectTimer = setTimeout(() => this.#connect(), this.#delay);
      this.#delay = Math.min(this.#delay * 2, 30000);
    };
  }

  async #handle(frame: { type?: string; payload?: SealedPayload }) {
    if (frame.type === 'ready') {
      this.#delay = 1000;
      this.#setStatus('connected');
      if (this.#role === 'host') {
        this.#sendEnvelope({ t: 'present', from: this.peerId });
      } else {
        this.#sendEnvelope({ t: 'join', from: this.peerId });
      }
      return;
    }

    if ((frame.type !== 'ephemeral' && frame.type !== 'message') || !frame.payload) return;
    let message: Envelope;
    try {
      message = await unseal(this.#key, frame.payload);
    } catch {
      return;
    }
    if (typeof message.from !== 'string') return;

    if (message.t === 'signal') {
      if (typeof message.channel !== 'string' || message.from === this.peerId) return;
      if (this.#role === 'host') {
        if (message.to && message.to !== this.peerId) {
          // Relay guest-to-guest signal directly to target peer.
          this.#sendEnvelope(message, message.to);
          return;
        }
        if (!message.to) {
          // Broadcast guest signal to all other guests as well as local host listeners.
          this.#sendEnvelope(message);
        }
        this.#dispatchSignal(message.channel, message.from, message.data);
      } else {
        if (message.to && message.to !== this.peerId) return;
        this.#dispatchSignal(message.channel, message.from, message.data);
      }
      return;
    }

    if (this.#role === 'host') {
      if (message.t === 'join') {
        for (const handler of this.#joinHandlers) handler(message.from);
      } else if (message.t === 'data') {
        for (const handler of this.#messageHandlers) handler(message.from, message.data);
      }
    } else if (message.t === 'present') {
      this.#sendEnvelope({ t: 'join', from: this.peerId });
    } else if (message.t === 'data') {
      for (const handler of this.#messageHandlers) handler(message.from, message.data);
    }
  }

  #sendEnvelope(message: Envelope, to?: string) {
    this.#sending = this.#sending.then(() => this.#sendNow(message, to));
    return this.#sending;
  }

  async #sendNow(message: Envelope, to?: string) {
    const payload = await seal(this.#key, message);
    const socket = this.#socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || this.status !== 'connected') return;
    const frame: Record<string, unknown> = {
      type: 'message',
      message_id: random(12),
      payload,
      ephemeral: true,
    };
    if (to) frame.target_device_id = to;
    socket.send(JSON.stringify(frame));
  }

  sendData(data: unknown, to?: string) {
    return this.#sendEnvelope({ t: 'data', from: this.peerId, data }, to);
  }

  sendSignal(channel: string, data: unknown, to?: string) {
    const envelope: Envelope = to
      ? { t: 'signal', from: this.peerId, to, channel, data }
      : { t: 'signal', from: this.peerId, channel, data };
    // Host targets the specific peer on the relay; guests always send to host for forwarding.
    return this.#sendEnvelope(envelope, this.#role === 'host' ? to : undefined);
  }

  onSignal(channel: string, handler: (from: string, data: unknown) => void) {
    let set = this.#signalHandlers.get(channel);
    if (!set) {
      set = new Set();
      this.#signalHandlers.set(channel, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
      if (set && set.size === 0) this.#signalHandlers.delete(channel);
    };
  }

  onMessage(handler: (from: string, data: unknown) => void) {
    this.#messageHandlers.add(handler);
    return () => {
      this.#messageHandlers.delete(handler);
    };
  }

  onPeerJoin(handler: (peerId: string) => void) {
    this.#joinHandlers.add(handler);
    return () => {
      this.#joinHandlers.delete(handler);
    };
  }

  onStatus(handler: (status: RoomStatus) => void) {
    this.#statusHandlers.add(handler);
    handler(this.status);
    return () => {
      this.#statusHandlers.delete(handler);
    };
  }

  close() {
    this.#closed = true;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    this.#socket?.close();
    this.#socket = null;
    this.#setStatus('closed');
  }
}

const createSignalTransport = (room: RelayRoom): RoomSignalTransport => ({
  get peerId() {
    return room.peerId;
  },
  sendSignal: (channel, data, to) => room.sendSignal(channel, data, to),
  onSignal: (channel, handler) => room.onSignal(channel, handler),
});

/** Create (or resume, if `existingCode` is provided) an E2EE room as the authoritative host. */
export const hostRoom = async <TOut = unknown, TIn = unknown>(
  existingCode?: string,
  peerId?: string,
): Promise<HostRoom<TOut, TIn>> => {
  const { roomId, rawKey } = existingCode ? parseCode(existingCode) : { roomId: random(9), rawKey: random(32) };
  const key = await importKey(rawKey);
  const room = new RelayRoom(roomId, rawKey, key, 'host', peerId);
  const signalTransport = createSignalTransport(room);
  return {
    get code() {
      return room.code;
    },
    get peerId() {
      return room.peerId;
    },
    get status() {
      return room.status;
    },
    broadcast: (data) => room.sendData(data),
    sendTo: (targetPeerId, data) => room.sendData(data, targetPeerId),
    onMessage: (handler) => room.onMessage((from, data) => handler(from, data as TIn)),
    onPeerJoin: (handler) => room.onPeerJoin(handler),
    onStatus: (handler) => room.onStatus(handler),
    close: () => room.close(),
    [ROOM_SIGNAL_TRANSPORT]: signalTransport,
  };
};

/** Join an existing E2EE room as a guest using the host's `room.code`. */
export const joinRoom = async <TOut = unknown, TIn = unknown>(
  code: string,
  peerId?: string,
): Promise<GuestRoom<TOut, TIn>> => {
  const { roomId, rawKey } = parseCode(code);
  const key = await importKey(rawKey);
  const room = new RelayRoom(roomId, rawKey, key, 'guest', peerId);
  const signalTransport = createSignalTransport(room);
  return {
    get code() {
      return room.code;
    },
    get peerId() {
      return room.peerId;
    },
    get status() {
      return room.status;
    },
    send: (data) => room.sendData(data),
    onMessage: (handler) => room.onMessage((_from, data) => handler(data as TIn)),
    onStatus: (handler) => room.onStatus(handler),
    close: () => room.close(),
    [ROOM_SIGNAL_TRANSPORT]: signalTransport,
  };
};
