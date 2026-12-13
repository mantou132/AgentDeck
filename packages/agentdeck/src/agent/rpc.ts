import type { RpcErrorCode } from 'src/bindings/RpcErrorCode';

export type RpcId = string | number;

export type CallOptions = {
  timeoutMs: number;
  timeoutMessage: string;
  /** Skip Relay storage: fail at once while the host is offline, and never replay a late reply. */
  ephemeral?: boolean;
};

export type RpcMessage = {
  id?: RpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: string;
  /** Set next to `error` for failures the host classified, e.g. `auth_required`. */
  code?: RpcErrorCode;
  /** Optional structured details paired with `code`, e.g. `{ authMethods }`. */
  data?: unknown;
  event?: unknown;
  /** Skip Relay storage; the host answers this request the same way. */
  ephemeral?: boolean;
};

type PendingCall = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  onEvent?: (event: unknown) => void | Promise<void>;
  ephemeral?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  startTimer?: () => void;
};

type Handler = (params: unknown) => unknown | Promise<unknown>;

/** A failed call; `code` and `data` come from the host's reply. */
export class RpcError extends Error {
  code?: RpcErrorCode;
  data?: unknown;

  constructor(message: string, code?: RpcErrorCode, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export class RpcPeer {
  #send: (message: RpcMessage) => void | Promise<void>;
  #onTimeout?: (id: RpcId) => void | Promise<void>;
  #pending = new Map<RpcId, PendingCall>();
  #handlers = new Map<string, Handler>();
  #notifyHandlers = new Map<string, Handler>();
  #timersPaused = false;

  constructor(send: (message: RpcMessage) => void | Promise<void>, onTimeout?: (id: RpcId) => void | Promise<void>) {
    this.#send = send;
    this.#onTimeout = onTimeout;
  }

  call = <T>(
    method: string,
    params: unknown = {},
    onEvent?: (event: unknown) => void | Promise<void>,
    options?: CallOptions,
    callId?: RpcId,
  ) => {
    const id = callId ?? crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      const pending: PendingCall = {
        resolve: resolve as (value: unknown) => void,
        reject,
        onEvent,
        ephemeral: options?.ephemeral,
      };
      this.#pending.set(id, pending);
      if (options) {
        // Counted from the last frame: a long event stream (e.g. a load replay) keeps the call alive.
        pending.startTimer = () => {
          clearTimeout(pending.timer);
          if (this.#timersPaused && !pending.ephemeral) {
            pending.timer = undefined;
            return;
          }
          pending.timer = setTimeout(() => {
            if (!this.#takePending(id)) return;
            reject(new Error(options.timeoutMessage));
            Promise.resolve()
              .then(() => this.#onTimeout?.(id))
              .catch(console.error);
          }, options.timeoutMs);
        };
        pending.startTimer();
      }
      const failed = (error: unknown) => {
        this.#takePending(id)?.reject(error instanceof Error ? error : new Error(String(error)));
      };
      try {
        Promise.resolve(this.#send({ id, method, params, ephemeral: !!options?.ephemeral })).catch(failed);
      } catch (error) {
        failed(error);
      }
    });
  };

  /** Restart a pending call's timeout, e.g. while frames queued ahead of its reply are still arriving. */
  touch = (id: RpcId) => this.#pending.get(id)?.startTimer?.();

  hasPending = (id: RpcId) => this.#pending.has(id);

  /** Suspends reliable call timeouts while the app is hidden so backgrounding does not cause false timeouts on resume. */
  pauseTimers = () => {
    this.#timersPaused = true;
    for (const pending of this.#pending.values()) {
      if (pending.ephemeral) continue;
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
  };

  /** Restarts suspended reliable call timeouts when the app returns to the foreground. */
  resumeTimers = () => {
    if (!this.#timersPaused) return;
    this.#timersPaused = false;
    for (const pending of this.#pending.values()) {
      if (!pending.ephemeral) pending.startTimer?.();
    }
  };

  handle = (method: string, handler: Handler) => this.#handlers.set(method, handler);

  onNotify = (method: string, handler: Handler) => this.#notifyHandlers.set(method, handler);

  /** Fire-and-forget notification; set `ephemeral` to bypass the Relay outbox. */
  notify = (method: string, params: unknown = {}, ephemeral = false) => {
    this.#post({ method, params, ...(ephemeral ? { ephemeral: true } : {}) });
  };

  dispatch = (message: RpcMessage) => {
    const { id, method } = message;
    if (id !== undefined && method !== undefined) {
      const handler = this.#handlers.get(method);
      if (!handler) {
        this.#post({ id, error: `Unknown method: ${method}` });
        return;
      }

      let result: unknown | Promise<unknown>;
      try {
        result = handler(message.params);
      } catch (error) {
        this.#post({ id, error: error instanceof Error ? error.message : String(error) });
        return;
      }

      Promise.resolve(result).then(
        (value) => this.#post({ id, result: value ?? null }),
        (error) => this.#post({ id, error: error instanceof Error ? error.message : String(error) }),
      );
      return;
    }
    if (id !== undefined) {
      const pending = this.#pending.get(id);
      if (!pending) return;
      if ('event' in message) {
        pending.startTimer?.();
        // A failing handler fails its call, sync or async: thrown at the transport, the Relay would replay the frame.
        const failed = (error: unknown) => {
          this.#takePending(id);
          pending.reject(error instanceof Error ? error : new Error(String(error)));
        };
        try {
          return Promise.resolve(pending.onEvent?.(message.event)).catch(failed);
        } catch (error) {
          failed(error);
        }
        return;
      }
      this.#takePending(id);
      if (typeof message.error === 'string') pending.reject(new RpcError(message.error, message.code, message.data));
      else pending.resolve(message.result);
      return;
    }
    if (method !== undefined) {
      const handler = this.#notifyHandlers.get(method);
      if (!handler) return;
      let result: unknown | Promise<unknown>;
      try {
        result = handler(message.params);
      } catch (error) {
        console.error(`RPC notification failed: ${method}`, error);
        return;
      }
      Promise.resolve(result).catch((error) => console.error(`RPC notification failed: ${method}`, error));
    }
  };

  rejectAll = (error: Error) => {
    for (const id of this.#pending.keys()) this.#takePending(id)?.reject(error);
  };

  /** Fails a single pending call at once and runs `#onTimeout` so callers can withdraw it from the outbox. */
  cancel = (id: RpcId, error: Error) => {
    const pending = this.#takePending(id);
    if (!pending) return;
    pending.reject(error);
    Promise.resolve()
      .then(() => this.#onTimeout?.(id))
      .catch(console.error);
  };

  /** Fails timed calls at once and runs `#onTimeout` so callers (e.g. Relay outbox) can withdraw them. */
  rejectTimed = (error: Error) => {
    for (const [id, pending] of this.#pending) {
      if (!pending.startTimer) continue;
      this.#takePending(id)?.reject(error);
      Promise.resolve()
        .then(() => this.#onTimeout?.(id))
        .catch(console.error);
    }
  };

  /** Fails ephemeral calls at once: a reply lost with the connection is never replayed. */
  rejectEphemeral = (error: Error) => {
    for (const [id, pending] of this.#pending) if (pending.ephemeral) this.#takePending(id)?.reject(error);
  };

  #takePending = (id: RpcId) => {
    const pending = this.#pending.get(id);
    this.#pending.delete(id);
    clearTimeout(pending?.timer);
    return pending;
  };

  #post = (message: RpcMessage) => {
    Promise.resolve()
      .then(() => this.#send(message))
      .catch(console.error);
  };
}
