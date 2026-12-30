import { type OutboundMessage, RelayClient, type RelayConnectionState, type RelayStore } from 'relay-client-ts';
import {
  AgentApi,
  type AuthStateUpdate,
  type ClientSkills,
  type SessionEvent,
  type SessionStateUpdate,
  type UserInput,
} from 'src/agent/api';
import { isPairingId } from 'src/agent/encryption';
import { RelayCodec } from 'src/agent/relay-codec';
import { clearRelayStore, indexedDbRelayStore } from 'src/agent/relay-store';
import type { RpcId, RpcMessage } from 'src/agent/rpc';
import { type AgentInfo, DEVICE_ID_KEY, isDaemonOutdated, RELAY_URL } from 'src/config';
import { i18n } from 'src/i18n';

/** Sent before the host counts as connected. */
const HANDSHAKE_METHODS = new Set(['peer_attach', 'skills_install']);
const CONNECTING_STATES = new Set<ConnectionState>(['connecting', 'reconnecting', 'attaching']);
const ATTACH_RETRY_MIN_MS = 3_000;
const ATTACH_RETRY_MAX_MS = 30_000;
const ATTACH_RETRY_MAX_WITHOUT_PRESENCE = 3;

type HostSyncOptions = {
  metadataOnly: boolean;
  deviceId: string;
  skills?: ClientSkills;
  agentApi: AgentApi;
  onStateChange: (state: ConnectionState, error?: string) => void;
  onSynced?: (sentToken: string | null | undefined) => void;
};

type InitTransportOptions = {
  initialRelayId: string;
  initialRelayUrl?: string;
  onUserInput: (input: UserInput) => void;
  onMessage: MessageHandler;
  ackHead?: boolean;
  skills?: ClientSkills;
};

export type ConnectionState = RelayConnectionState | 'attaching' | 'unavailable';

export type TransportMessage =
  /** Host info comes with `connected`; old hosts omit `hostVersion`, `hostname` and `restrictedFeatures`. */
  | {
      type: 'connection';
      connection: ConnectionState;
      error?: string;
      hostVersion?: string;
      upgradeWarning?: string;
      hostname?: string;
      home?: string;
      memoryPath?: string;
      customAgents?: AgentInfo[];
      allowedAgents?: string[];
      restrictedFeatures?: string[];
      skillsReady?: boolean;
    }
  | { type: 'delivery_error'; error: string }
  | { type: 'session_event'; agent: string; sessionId: string; epoch: string; event: SessionEvent }
  | { type: 'session_state'; state: SessionStateUpdate }
  | { type: 'user_input_resolved'; agent: string; sessionId: string; requestId: string }
  | { type: 'session_ended'; sessionId: string }
  | { type: 'session_recycled'; sessionId: string }
  | { type: 'session_deleted'; sessionId: string }
  | { type: 'session_unread'; agent: string; sessionId: string; unread: boolean }
  | { type: 'prompt_suggestion'; sessionId: string; suggestion: string }
  | { type: 'auth_state'; state: AuthStateUpdate };

type MessageHandler = (message: TransportMessage) => void;

export type TransportOptions = {
  ackHead?: boolean;
  relayUrl?: string;
  deviceId?: string;
  /** Skills declared to the host; the enabled ones are loaded into sessions. */
  skills?: ClientSkills;
};

// ---------------------------------------------------------------------------
// 1. Outbox Storage Layer
// ---------------------------------------------------------------------------

/** Wraps a RelayStore so the outbox holds encoded payloads, and tracks which RPC each entry carries. */
class RpcOutboxStore implements RelayStore {
  #active = true;
  #baseStore: RelayStore;
  #codec: RelayCodec;
  #deliveries = new Map<string, Pick<RpcMessage, 'id' | 'method'>>();

  constructor(baseStore: RelayStore, codec: RelayCodec) {
    this.#baseStore = baseStore;
    this.#codec = codec;
  }

  dispose(): void {
    this.#active = false;
  }

  async outbox(): Promise<OutboundMessage[]> {
    if (!this.#active) return [];
    const messages = await this.#baseStore.outbox();
    for (const message of messages) {
      if (this.#deliveries.has(message.messageId)) continue;
      const payload = this.#codec.readOutgoing(message.payload);
      this.#deliveries.set(message.messageId, { id: payload?.id, method: payload?.method });
    }
    return messages;
  }

  async enqueue(message: OutboundMessage): Promise<void> {
    if (!this.#active) return;
    const { id, method } = message.payload as RpcMessage;
    const payload = this.#codec.encode(message.payload as RpcMessage, false, message.messageId);

    try {
      await this.#baseStore.enqueue({ ...message, payload });
    } catch {
      throw new Error(i18n.get('error.storageFailed'));
    }

    if (!this.#active) return;
    this.#deliveries.set(message.messageId, { id, method });
  }

  lastReceived(): number | undefined | Promise<number | undefined> {
    return this.#baseStore.lastReceived();
  }

  markReceived(sequence: number): void | Promise<void> {
    if (this.#active) return this.#baseStore.markReceived(sequence);
  }

  async removeFromOutbox(messageId: string): Promise<void> {
    if (!this.#active) return;
    await this.#baseStore.removeFromOutbox(messageId);
    this.#deliveries.delete(messageId);
  }

  getDelivery(messageId: string): Pick<RpcMessage, 'id' | 'method'> | undefined {
    return this.#deliveries.get(messageId);
  }

  async withdrawRpc(id: RpcId): Promise<void> {
    if (!this.#active) return;
    for (const message of await this.#baseStore.outbox()) {
      if (!this.#active) return;
      const payload = this.#codec.readOutgoing(message.payload);
      if (payload?.id === id && payload?.method) {
        await this.removeFromOutbox(message.messageId);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 2. Host Session Manager (peer_attach & push token state machine)
// ---------------------------------------------------------------------------

class HostSessionManager {
  #peerId: number | undefined;
  #hostVersion: string | undefined;
  #hostname: string | undefined;
  #home: string | undefined;
  #memoryPath: string | undefined;
  #customAgents: AgentInfo[] | undefined;
  #allowedAgents: string[] | undefined;
  #restrictedFeatures: string[] | undefined;
  #skillsReady = false;
  #attachId: RpcId | undefined;
  #attaching: Promise<void> | undefined;
  #fcmToken: string | null | undefined;
  #syncedFcmToken: string | null | undefined;
  #attachVersion = 0;

  get peerId() {
    return this.#peerId;
  }

  set peerId(id: number | undefined) {
    this.#peerId = id;
  }

  get hostVersion() {
    return this.#hostVersion;
  }

  get hostname() {
    return this.#hostname;
  }

  get home() {
    return this.#home;
  }

  get memoryPath() {
    return this.#memoryPath;
  }

  get restrictedFeatures() {
    return this.#restrictedFeatures;
  }

  get skillsReady() {
    return this.#skillsReady;
  }

  get customAgents() {
    return this.#customAgents;
  }

  get allowedAgents() {
    return this.#allowedAgents;
  }

  get attachId() {
    return this.#attachId;
  }

  set attachId(id: RpcId | undefined) {
    this.#attachId = id;
  }

  get attaching() {
    return this.#attaching;
  }

  get fcmToken() {
    return this.#fcmToken;
  }

  invalidate(): RpcId | undefined {
    const id = this.#attachId;
    this.#attachVersion++;
    this.#attaching = undefined;
    this.#attachId = undefined;
    return id;
  }

  reset(): void {
    this.#peerId = undefined;
    this.#skillsReady = false;
    this.invalidate();
  }

  updateFcmToken(token: string | null, onTokenNeedsSync: () => void): void {
    this.#fcmToken = token;
    if (token !== this.#syncedFcmToken) {
      onTokenNeedsSync();
    }
  }

  sync(options: HostSyncOptions): Promise<void> {
    if (this.#attaching) return this.#attaching;

    const version = ++this.#attachVersion;
    const silent = options.metadataOnly;
    const sentToken = this.#fcmToken;

    if (!silent) options.onStateChange('attaching');

    this.#attaching = options.agentApi
      .attachPeer(options.deviceId, sentToken, options.skills)
      .then(async (result) => {
        if (version !== this.#attachVersion) return;
        if (!Number.isSafeInteger(result?.peerId) || result.peerId <= 0) {
          throw new Error(i18n.get('error.invalidDeviceId'));
        }
        const peerChanged = this.#peerId !== result.peerId;
        this.#peerId = result.peerId;
        // Before `connected`, so the first session after a skills change already has them.
        const skills = options.skills;
        let skillsReady = Boolean(skills);
        if (result.skillsMissing && skills) {
          // Skills are optional: a failed install leaves sessions without them until the next attach retries.
          try {
            await options.agentApi.installSkills(await skills.load());
          } catch (error) {
            skillsReady = false;
            console.error('Failed to install skills:', error);
          }
          if (version !== this.#attachVersion) return;
        }
        this.#hostVersion = result.version;
        this.#hostname = result.hostname;
        this.#home = result.home;
        this.#memoryPath = result.memoryPath;
        this.#customAgents = result.customAgents;
        this.#allowedAgents = Array.isArray(result.allowedAgents) ? result.allowedAgents : undefined;
        this.#restrictedFeatures = result.restrictedFeatures;
        this.#skillsReady = skillsReady;
        this.#syncedFcmToken = sentToken;
        if (!silent || peerChanged) options.onStateChange('connected');
      })
      .catch((error) => {
        if (version !== this.#attachVersion) return;
        if (silent) console.error('Failed to synchronize push registration:', error);
        else options.onStateChange('unavailable', error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (version === this.#attachVersion) {
          this.#attaching = undefined;
          this.#attachId = undefined;
          options.onSynced?.(sentToken);
        }
      });

    return this.#attaching;
  }

  isPayloadAllowed(data: Record<string, unknown>): boolean {
    const isAttachResponse = this.#attachId !== undefined && data?.id === this.#attachId;
    if (
      !isAttachResponse &&
      typeof data?.peerId === 'number' &&
      this.#peerId !== undefined &&
      data.peerId !== this.#peerId
    ) {
      return false;
    }
    return true;
  }
}

// ---------------------------------------------------------------------------
// 3. Transport Orchestrator
// ---------------------------------------------------------------------------

class AgentTransport {
  readonly agentApi: AgentApi;
  readonly hostSession = new HostSessionManager();

  #upgradeWarned = false;
  #messageHandlers = new Set<MessageHandler>();
  #connectionState: ConnectionState = 'disconnected';
  #currentRelayId = '';
  #currentDeviceId: string | undefined;
  #currentOptions: TransportOptions | undefined;
  #relayConnected = false;

  #relayClient: RelayClient | undefined;
  #codec: RelayCodec | undefined;
  #outboxStore: RpcOutboxStore | undefined;

  #unavailableReason: 'host_offline' | 'attach_failed' | undefined;
  #attachRetryTimer: ReturnType<typeof setTimeout> | undefined;
  #attachRetryDelay = ATTACH_RETRY_MIN_MS;
  #attachRetryAttempts = 0;
  #unbindResume: (() => void) | undefined;
  #connectionWaiters = new Set<() => void>();

  constructor() {
    this.agentApi = new AgentApi(
      async (message) => {
        if (
          message.method &&
          !HANDSHAKE_METHODS.has(message.method) &&
          !message.ephemeral &&
          CONNECTING_STATES.has(this.#connectionState)
        ) {
          await this.#waitForReconnect();
          if (message.id !== undefined) {
            if (!this.agentApi.isPending(message.id)) return;
            this.agentApi.touch(message.id);
          }
        }
        const client = this.#relayClient;
        const codec = this.#codec;
        if (!client || !codec) throw new Error(i18n.get('error.relayNotConfigured'));
        if (message.method && !HANDSHAKE_METHODS.has(message.method) && this.#connectionState !== 'connected') {
          throw new Error(i18n.get('error.remoteNotConnectedRetry'));
        }
        if (message.method === 'peer_attach') {
          this.hostSession.attachId = message.id;
        }
        if (this.hostSession.peerId !== undefined) {
          (message as Record<string, unknown>).peerId = this.hostSession.peerId;
        }
        if (message.ephemeral) {
          // For calls, the RPC id doubles as the Relay message id so `onUndeliverable` names the call directly.
          const messageId = message.id !== undefined ? String(message.id) : crypto.randomUUID();
          const payload = codec.encode(message, true, messageId);
          try {
            client.sendEphemeral(payload, undefined, messageId);
          } catch {
            if (message.id !== undefined) throw new Error(i18n.get('error.remoteNotConnectedRetry'));
          }
          return;
        }
        try {
          await client.send(message);
        } catch (error) {
          if (!message.method && this.#relayClient === client) this.#reportReplyFailure();
          throw error;
        }
      },
      async (id) => {
        await this.#outboxStore?.withdrawRpc(id);
      },
    );
    // With presence, `peer_connected` already re-attaches.
    this.agentApi.setHostReconnectedHandler(() => {
      if (!this.hasPresence) this.syncHostConnection();
    });
  }

  getDeviceId(): string {
    if (this.#currentDeviceId) return this.#currentDeviceId;
    if (typeof localStorage !== 'undefined') {
      let id = localStorage.getItem(DEVICE_ID_KEY);
      if (!id) {
        id = crypto.randomUUID();
        localStorage.setItem(DEVICE_ID_KEY, id);
      }
      return id;
    }
    return crypto.randomUUID();
  }

  addMessageHandler(handler: MessageHandler): () => void {
    this.#messageHandlers.add(handler);
    return () => {
      this.#messageHandlers.delete(handler);
    };
  }

  dispatchMessage(message: TransportMessage) {
    for (const handler of this.#messageHandlers) handler(message);
  }

  #waitForReconnect(): Promise<void> {
    if (!CONNECTING_STATES.has(this.#connectionState)) return Promise.resolve();
    return new Promise((resolve) => this.#connectionWaiters.add(resolve));
  }

  #emitConnection(connection: ConnectionState, error = '') {
    this.#connectionState = connection;
    if (connection !== 'unavailable') this.#unavailableReason = undefined;
    const host = connection === 'connected' ? this.hostSession : undefined;
    const warn = host && !this.#upgradeWarned && isDaemonOutdated(host.hostVersion);
    if (warn) this.#upgradeWarned = true;
    this.dispatchMessage({
      type: 'connection',
      connection,
      error,
      hostVersion: host?.hostVersion,
      upgradeWarning: warn ? i18n.get('error.daemonOutdated') : undefined,
      hostname: host?.hostname,
      home: host?.home,
      memoryPath: host?.memoryPath,
      customAgents: host?.customAgents,
      allowedAgents: host?.allowedAgents,
      restrictedFeatures: host?.restrictedFeatures,
      skillsReady: host?.skillsReady,
    });
    if (!CONNECTING_STATES.has(connection) && this.#connectionWaiters.size) {
      for (const resolve of this.#connectionWaiters) resolve();
      this.#connectionWaiters.clear();
    }
  }

  #reportReplyFailure() {
    this.dispatchMessage({
      type: 'delivery_error',
      error: i18n.get('error.deliveryReplyFailed'),
    });
  }

  updateFcmToken(token: string | null) {
    this.hostSession.updateFcmToken(token, () => {
      if (this.#connectionState === 'connected') this.syncHostConnection(true);
    });
  }

  /** Re-declares skills; a connected host gets them by attaching again, later sessions use them. */
  updateSkills(skills: ClientSkills) {
    if (!this.#currentOptions) return;
    this.#currentOptions = { ...this.#currentOptions, skills };
    if (this.#connectionState === 'connected') this.syncHostConnection(true);
  }

  /** Waits for any in-flight `peer_attach` (including chained re-syncs from `onSynced`) to finish. */
  async waitForHostSync(): Promise<void> {
    while (this.hostSession.attaching) {
      await this.hostSession.attaching;
    }
  }

  /** Whether the Relay reports host presence, which makes `host_reconnected` redundant. */
  get hasPresence(): boolean {
    return this.#relayClient?.peers !== undefined;
  }

  #hostMayBeOnline(): boolean {
    return !this.hasPresence || (this.#relayClient?.peers?.size ?? 0) > 0;
  }

  #clearAttachRetry(resetBackoff = false) {
    clearTimeout(this.#attachRetryTimer);
    this.#attachRetryTimer = undefined;
    if (resetBackoff) {
      this.#attachRetryDelay = ATTACH_RETRY_MIN_MS;
      this.#attachRetryAttempts = 0;
    }
  }

  #scheduleAttachRetry(client: RelayClient, relayId: string) {
    this.#clearAttachRetry();
    if (this.#relayClient !== client || this.#currentRelayId !== relayId || !this.#relayConnected) return;
    if (!this.#hostMayBeOnline()) return;
    if (!this.hasPresence && this.#attachRetryAttempts >= ATTACH_RETRY_MAX_WITHOUT_PRESENCE) return;
    const delay = this.#attachRetryDelay;
    this.#attachRetryDelay = Math.min(delay * 2, ATTACH_RETRY_MAX_MS);
    this.#attachRetryAttempts++;
    this.#attachRetryTimer = setTimeout(() => {
      this.#attachRetryTimer = undefined;
      if (this.#relayClient === client && this.#relayConnected && this.#hostMayBeOnline()) {
        this.syncHostConnection();
      }
    }, delay);
  }

  #invalidateAttach() {
    const id = this.hostSession.invalidate();
    if (id !== undefined) {
      this.agentApi.cancel(id, new Error(i18n.get('error.remoteNotConnectedRetry')));
    }
  }

  #handleResume = () => {
    if (!this.#relayClient) return;
    if (this.#connectionState === 'reconnecting') {
      this.reconnect(false);
      return;
    }
    if (this.#connectionState === 'unavailable') {
      if (this.#relayConnected) {
        if (this.#unavailableReason === 'attach_failed' && this.#hostMayBeOnline()) {
          this.#clearAttachRetry(true);
          this.syncHostConnection();
        }
      } else {
        this.reconnect(false);
      }
    }
  };

  #bindResume() {
    this.#unbindResume?.();
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      this.agentApi.pauseTimers();
    }
    const onVisibilityChange = () => {
      if (typeof document === 'undefined') return;
      if (document.visibilityState === 'hidden') {
        this.agentApi.pauseTimers();
      } else if (document.visibilityState === 'visible') {
        this.agentApi.resumeTimers();
        this.#handleResume();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.#handleResume);
    }
    this.#unbindResume = () => {
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', this.#handleResume);
      }
    };
  }

  /** The host left the Relay: requests sent to it now get no reply, so fail them instead of waiting. */
  #hostOffline() {
    this.#clearAttachRetry(true);
    this.#invalidateAttach();
    this.#unavailableReason = 'host_offline';
    this.#emitConnection('unavailable', i18n.get('error.hostOffline'));
    this.agentApi.rejectTimed(new Error(i18n.get('error.hostOffline')));
  }

  syncHostConnection(metadataOnly = false): Promise<void> {
    if (!this.#relayConnected) return Promise.resolve();
    if (this.hostSession.attaching) return this.hostSession.attaching;
    const client = this.#relayClient;
    const relayId = this.#currentRelayId;
    if (!client) return Promise.resolve();
    this.#clearAttachRetry();
    const skills = this.#currentOptions?.skills;
    return this.hostSession.sync({
      metadataOnly: metadataOnly && this.#connectionState === 'connected',
      deviceId: this.getDeviceId(),
      skills,
      agentApi: this.agentApi,
      onStateChange: (state, error) => {
        if (state === 'unavailable') this.#unavailableReason = 'attach_failed';
        this.#emitConnection(state, error);
        if (state === 'connected') this.#clearAttachRetry(true);
        else if (state === 'unavailable') this.#scheduleAttachRetry(client, relayId);
      },
      // The token or the skills may have changed while this attach was on its way.
      onSynced: (sentToken) => {
        const changed = this.hostSession.fcmToken !== sentToken || this.#currentOptions?.skills !== skills;
        if (this.#connectionState === 'connected' && changed) this.syncHostConnection(true);
      },
    });
  }

  start(relayId: string, options?: TransportOptions) {
    if (!isPairingId(relayId)) return;
    const sameRelay = (this.#currentOptions?.relayUrl || '') === (options?.relayUrl || '');
    const sameDevice = this.#currentDeviceId === options?.deviceId;
    if (this.#relayClient && this.#currentRelayId === relayId && sameRelay && sameDevice) {
      this.#currentOptions = options;
      this.reconnect(true);
      return;
    }
    this.close();

    this.#currentRelayId = relayId;
    this.#currentOptions = options;
    this.#currentDeviceId = options?.deviceId;

    const deviceId = this.getDeviceId();
    const codec = new RelayCodec(relayId, deviceId);
    const { routeId } = codec;
    this.#codec = codec;

    const store = new RpcOutboxStore(indexedDbRelayStore(routeId), codec);
    this.#outboxStore = store;

    const client = new RelayClient({
      relayId: routeId,
      endpoint: '2',
      deviceId,
      relayUrl: options?.relayUrl || RELAY_URL,
      ackHead: options?.ackHead ?? false,
      store,
      onMessageRejected: (messageId, reason) => {
        if (this.#relayClient !== client) return;
        const delivery = store.getDelivery(messageId);
        if (!delivery) return;
        if (delivery.id !== undefined && delivery.method) {
          const error = reason.startsWith('queue_full:')
            ? i18n.get('error.relayQueueFull')
            : i18n.get('error.relayRejected');
          this.agentApi.dispatch({ id: delivery.id, error });
        } else {
          this.#reportReplyFailure();
        }
      },
      onUndeliverable: (messageId) => {
        if (this.#relayClient !== client) return;
        this.agentApi.dispatch({ id: messageId, error: i18n.get('error.remoteNotConnectedRetry') });
      },
      onPayload: async (payload) => {
        if (this.#relayClient !== client) return;
        await this.#receiveEncoded(() => codec.decode(payload));
      },
      onBinary: async (data) => {
        if (this.#relayClient !== client) return;
        await this.#receiveEncoded(() => codec.decodeBinary(data));
      },
      // Endpoint 1 only ever holds the host, so any peer is the host. Peers already online are
      // reported before `connected` and handled there.
      onPeerConnected: () => {
        if (this.#relayClient !== client || !this.#relayConnected) return;
        // A new host connection, also one replacing a stale socket, may have dropped an earlier attach.
        this.#clearAttachRetry(true);
        this.#invalidateAttach();
        this.syncHostConnection();
      },
      onPeerDisconnected: () => {
        if (this.#relayClient !== client || !this.#relayConnected) return;
        this.#hostOffline();
      },
      onStateChange: (connection, error = '') => {
        if (this.#relayClient !== client) return;
        if (connection === 'connected') {
          this.#relayConnected = true;
          // Without presence (`peers` undefined) the attach itself finds out whether the host is online.
          if (client.peers?.size === 0) this.#hostOffline();
          else this.syncHostConnection();
          return;
        }
        this.#relayConnected = false;
        this.#clearAttachRetry(true);
        this.#invalidateAttach();
        if (connection === 'preempted') {
          this.hostSession.peerId = undefined;
          this.agentApi.rejectAll(new Error(i18n.get('error.relayPreempted')));
        }
        const message =
          error === 'Relay connection timed out'
            ? i18n.get('error.relayTimeout')
            : error || (connection === 'preempted' ? i18n.get('error.relayPreempted') : '');
        this.#emitConnection(connection, message);
        // After the state change, so callers already see the reconnection when their call fails.
        this.agentApi.rejectEphemeral(new Error(i18n.get('error.remoteNotConnectedRetry')));
      },
    });

    this.#relayClient = client;
    this.#bindResume();
    client.connect({ ackHead: options?.ackHead });
  }

  /** A frame that cannot be decoded is dropped: failing the receive would make the Relay replay it on every reconnect. */
  async #receiveEncoded(decode: () => RpcMessage) {
    let message: RpcMessage;
    try {
      message = decode();
    } catch (error) {
      this.dispatchMessage({ type: 'delivery_error', error: error instanceof Error ? error.message : String(error) });
      return;
    }
    await this.#receive(message);
  }

  async #receive(message: RpcMessage) {
    if (!this.hostSession.isPayloadAllowed(message as Record<string, unknown>)) return;
    // After a reconnect the Relay replays the host's backlog first and the attach reply comes after it.
    const { attachId } = this.hostSession;
    if (attachId !== undefined && message.id !== attachId) this.agentApi.touch(attachId);
    await this.agentApi.dispatch(message);
  }

  reconnect(force = false) {
    this.#clearAttachRetry(true);
    if (!this.#relayClient) {
      if (isPairingId(this.#currentRelayId)) this.start(this.#currentRelayId, this.#currentOptions);
      return;
    }
    // No `ackHead`: one requested at start stays until a connection receives `ready`, where the client clears it.
    this.#relayClient.reconnect(force);
  }

  close() {
    const previous = this.#relayClient;
    this.#relayClient = undefined;
    this.#unbindResume?.();
    this.#unbindResume = undefined;
    this.#outboxStore?.dispose();
    this.#outboxStore = undefined;
    this.#codec = undefined;
    this.#relayConnected = false;
    this.#unavailableReason = undefined;
    this.#currentDeviceId = undefined;
    this.hostSession.reset();
    this.#clearAttachRetry(true);
    previous?.close();
    this.agentApi.resumeTimers();
    this.agentApi.rejectAll(new Error(i18n.get('error.relayClosed')));
    this.#emitConnection('disconnected');
  }
}

// ---------------------------------------------------------------------------
// 4. Singleton Facade Exports (100% Backwards Compatible)
// ---------------------------------------------------------------------------

const transport = new AgentTransport();

export const agentApi = transport.agentApi;
export const getDeviceId = () => transport.getDeviceId();
export const getPeerId = () => transport.hostSession.peerId;
export const addTransportMessageHandler = (handler: MessageHandler) => transport.addMessageHandler(handler);
export const updateFcmToken = (token: string | null) => transport.updateFcmToken(token);
export const updateTransportSkills = (skills: ClientSkills) => transport.updateSkills(skills);
export const waitForHostSync = () => transport.waitForHostSync();
export const syncHostConnection = (metadataOnly = false) => transport.syncHostConnection(metadataOnly);
export const startTransport = (relayId: string, options?: TransportOptions) => transport.start(relayId, options);
export const reconnectTransport = (force = false) => transport.reconnect(force);
export const closeTransport = () => transport.close();
export const clearTransportStorage = clearRelayStore;

let transportInitialized = false;
export const initTransport = (options: InitTransportOptions) => {
  transport.addMessageHandler(options.onMessage);
  if (transportInitialized) return;
  transportInitialized = true;
  agentApi.setUserInputHandler(options.onUserInput);
  agentApi.setUserInputResolvedHandler(({ agent, sessionId, requestId }) =>
    transport.dispatchMessage({ type: 'user_input_resolved', agent, sessionId, requestId }),
  );
  agentApi.setSessionEndedHandler(({ sessionId }) => transport.dispatchMessage({ type: 'session_ended', sessionId }));
  agentApi.setSessionRecycledHandler(({ sessionId }) =>
    transport.dispatchMessage({ type: 'session_recycled', sessionId }),
  );
  agentApi.setSessionDeletedHandler(({ sessionId }) =>
    transport.dispatchMessage({ type: 'session_deleted', sessionId }),
  );
  agentApi.setSessionUnreadHandler(({ agent, sessionId, unread }) =>
    transport.dispatchMessage({ type: 'session_unread', agent, sessionId, unread }),
  );
  agentApi.setPromptSuggestionHandler(({ sessionId, suggestion }) =>
    transport.dispatchMessage({ type: 'prompt_suggestion', sessionId, suggestion }),
  );
  agentApi.setSessionEventHandler(({ agent, sessionId, epoch, event }) =>
    transport.dispatchMessage({ type: 'session_event', agent, sessionId, epoch, event }),
  );
  agentApi.setSessionStateHandler((state) => transport.dispatchMessage({ type: 'session_state', state }));
  agentApi.setAuthStateHandler((state) => transport.dispatchMessage({ type: 'auth_state', state }));
  if (isPairingId(options.initialRelayId))
    startTransport(options.initialRelayId, {
      ackHead: options.ackHead,
      relayUrl: options.initialRelayUrl,
      skills: options.skills,
    });
};
