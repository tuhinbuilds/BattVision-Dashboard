/**
 * WebSocket client for /ws/telemetry.
 *
 * - Reconnects with exponential backoff: 1 s, 2 s, 4 s ... capped at 30 s.
 * - onclose and onerror both lead to exactly one reconnect attempt.
 * - Dispatches `telemetry`, `backend_status`, `diagnostic_alert`, `link_status`,
 *   `capacity_test` and `alert_rules` messages.
 *
 * The WebSocket constructor and timers are injectable so the behaviour can be tested
 * without a browser.
 */

export type SocketStatus = 'IDLE' | 'CONNECTING' | 'OPEN' | 'RECONNECTING' | 'STOPPED';

export interface SocketLike {
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  close(): void;
}

export interface TelemetrySocketCallbacks {
  onStatus?: (status: SocketStatus, info: { attempt: number; nextDelayMs: number | null }) => void;
  onTelemetry?: (data: unknown) => void;
  onBackendStatus?: (data: unknown) => void;
  onDiagnosticAlert?: (data: unknown) => void;
  onLinkStatus?: (data: unknown) => void;
  onCapacityTest?: (data: unknown) => void;
  onAlertRules?: (data: unknown) => void;
}

export interface TelemetrySocketOptions {
  createSocket?: (url: string) => SocketLike;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  minDelayMs?: number;
  maxDelayMs?: number;
}

export const RECONNECT_MIN_DELAY_MS = 1000;
export const RECONNECT_MAX_DELAY_MS = 30000;

/** Delay before reconnect attempt n (1-based): 1 s, 2 s, 4 s, 8 s, 16 s, 30 s, 30 s ... */
export function reconnectDelayMs(
  attempt: number,
  minDelayMs = RECONNECT_MIN_DELAY_MS,
  maxDelayMs = RECONNECT_MAX_DELAY_MS
): number {
  return Math.min(maxDelayMs, minDelayMs * 2 ** Math.max(0, attempt - 1));
}

export class TelemetrySocket {
  private socket: SocketLike | null = null;
  private timer: unknown = null;
  private attempt = 0;
  private stopped = true;
  private status: SocketStatus = 'IDLE';

  private readonly createSocket: (url: string) => SocketLike;
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;

  constructor(
    private readonly url: string,
    private readonly callbacks: TelemetrySocketCallbacks,
    options: TelemetrySocketOptions = {}
  ) {
    this.createSocket = options.createSocket ?? ((u) => new WebSocket(u) as unknown as SocketLike);
    this.setTimeoutFn = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn = options.clearTimeoutFn ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.minDelayMs = options.minDelayMs ?? RECONNECT_MIN_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? RECONNECT_MAX_DELAY_MS;
  }

  getStatus(): SocketStatus {
    return this.status;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      this.clearTimeoutFn(this.timer);
      this.timer = null;
    }
    this.detach();
    this.setStatus('STOPPED', null);
  }

  private setStatus(status: SocketStatus, nextDelayMs: number | null): void {
    this.status = status;
    this.callbacks.onStatus?.(status, { attempt: this.attempt, nextDelayMs });
  }

  private detach(): void {
    const s = this.socket;
    this.socket = null;
    if (!s) return;
    s.onopen = null;
    s.onmessage = null;
    s.onclose = null;
    s.onerror = null;
    try {
      s.close();
    } catch {
      // already closed
    }
  }

  private open(): void {
    if (this.stopped) return;
    this.setStatus(this.attempt === 0 ? 'CONNECTING' : 'RECONNECTING', null);
    let s: SocketLike;
    try {
      s = this.createSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = s;
    s.onopen = () => {
      if (this.socket !== s) return;
      this.attempt = 0;
      this.setStatus('OPEN', null);
    };
    s.onmessage = (ev) => {
      if (this.socket !== s) return;
      this.dispatch(ev.data);
    };
    const lost = (): void => {
      if (this.socket !== s) return; // onerror followed by onclose: handle once
      this.detach();
      this.scheduleReconnect();
    };
    s.onclose = lost;
    s.onerror = lost;
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    this.attempt += 1;
    const delay = reconnectDelayMs(this.attempt, this.minDelayMs, this.maxDelayMs);
    this.setStatus('RECONNECTING', delay);
    this.timer = this.setTimeoutFn(() => {
      this.timer = null;
      this.open();
    }, delay);
  }

  private dispatch(raw: unknown): void {
    if (typeof raw !== 'string') return;
    let envelope: unknown;
    try {
      envelope = JSON.parse(raw);
    } catch {
      return; // malformed frame
    }
    if (!envelope || typeof envelope !== 'object') return;
    const { event, data } = envelope as { event?: unknown; data?: unknown };
    switch (event) {
      case 'telemetry':
        this.callbacks.onTelemetry?.(data);
        break;
      case 'backend_status':
        this.callbacks.onBackendStatus?.(data);
        break;
      case 'diagnostic_alert':
        this.callbacks.onDiagnosticAlert?.(data);
        break;
      case 'link_status':
        this.callbacks.onLinkStatus?.(data);
        break;
      case 'capacity_test':
        this.callbacks.onCapacityTest?.(data);
        break;
      case 'alert_rules':
        this.callbacks.onAlertRules?.(data);
        break;
      default:
        break; // pong and unknown events are ignored
    }
  }
}
