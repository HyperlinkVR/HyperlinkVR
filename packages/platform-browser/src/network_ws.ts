import { Packr, Unpackr } from "msgpackr";
import type {
    ClientFrame,
    Delivery,
    IncomingMessage,
    LinkStats,
    NetworkEngine,
    NetworkRoom,
    Payload,
    PeerHello,
    PeerID,
    PeerInfo,
    RoomCapabilities,
    RoomCloseReason,
    RoomEvent,
    RoomKey,
    SendTarget,
    ServerFrame
} from "@hyperlinkvr/core";

export interface WSNetworkOptions {
    url: string;
    connect_timeout_ms?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

// resume attempts back off up to this, until the server's grace window runs out
const RESUME_BACKOFF_MS = [250, 500, 1000, 2000];

// reliable sends queued while the connection is down, flushed on resume
const MAX_QUEUED = 512;

// liveness: ping this often; this much silence means the connection is dead (a lost network can leave
// the socket looking open, and close() hangs waiting for the server's reply)
const PING_MS = 1000;
const SILENCE_MS = 3000;

// round trips kept for smoothing
const RTT_SAMPLES = 8;

const packr = new Packr();
const unpackr = new Unpackr();

const encode = (frame: ClientFrame): Uint8Array => packr.pack(frame);

const parse_server_frame = (data: Uint8Array): ServerFrame | null => {
    let raw: unknown;
    try {
        raw = unpackr.unpack(data);
    } catch {
        return null;
    }
    if (typeof raw !== "object" || raw === null || typeof (raw as { t?: unknown }).t !== "string") {
        return null;
    }
    return raw as ServerFrame;
};

class WSNetworkRoom implements NetworkRoom {
    readonly key: RoomKey;
    readonly self: PeerInfo;

    // TODO: when webtransit impl'd, enable unreliable delivery
    readonly capabilities: RoomCapabilities = { unreliable: false };

    #ws: WebSocket;
    readonly #url: string;
    readonly #token: string;
    readonly #grace_ms: number;
    readonly #peers = new Map<PeerID, PeerInfo>();
    #host: PeerID;
    #closed = false;
    #leaving = false;
    #reconnecting = false;
    #queued: Uint8Array[] = [];
    #last_heard = performance.now();
    #liveness: ReturnType<typeof setInterval>;
    #last_tick = performance.now();
    #rtt_samples: number[] = [];
    #peer_rtts: ReadonlyMap<PeerID, number> = new Map();
    // the os says the network is gone: no need to wait out the silence
    readonly #on_offline = () => this.#lose();

    readonly #message_handlers = new Set<(message: IncomingMessage) => void>();
    readonly #event_handlers = new Set<(event: RoomEvent) => void>();

    // messages can arrive before the caller attaches a handler, so buffer them until the first handler is attached
    #inbound_buffer: IncomingMessage[] | null = [];

    constructor(key: RoomKey, url: string, ws: WebSocket, welcome: Extract<ServerFrame, { t: "welcome" }>) {
        this.key = key;
        this.#url = url;
        this.#ws = ws;
        this.#token = welcome.token;
        this.#grace_ms = welcome.grace_ms;
        this.self = welcome.self;
        this.#host = welcome.host;
        for (const peer of welcome.peers) {
            this.#peers.set(peer.id, peer);
        }

        // take the socket over from the engine's join() handshake
        this.#bind(ws);

        this.#liveness = setInterval(() => {
            const now = performance.now();
            // the page stalled (a long load, a throttled tab), so the silence is ours: start it over
            if (now - this.#last_tick > PING_MS * 2) this.#last_heard = now;
            this.#last_tick = now;
            if (this.#closed || this.#reconnecting) return;
            if (now - this.#last_heard > SILENCE_MS) {
                this.#lose();
                return;
            }
            try {
                this.#ws.send(encode({ t: "ping", at: now, rtt: this.#rtt() }));
            } catch {
                this.#lose();
            }
        }, PING_MS);
        globalThis.addEventListener?.("offline", this.#on_offline);
    }

    #bind(ws: WebSocket) {
        ws.onmessage = (event) => this.#receive(event.data as ArrayBuffer);
        ws.onclose = () => this.#on_socket_gone(ws);
        ws.onerror = () => this.#on_socket_gone(ws);
    }

    peers(): PeerInfo[] {
        return [...this.#peers.values()];
    }

    host(): PeerID {
        return this.#host;
    }

    send(target: SendTarget, channel: string, payload: Payload, delivery: Delivery = "reliable"): void {
        if (this.#closed) {
            return;
        }

        // never loops back to self
        const to = target === "others" ? null : target === "host" ? this.#host : target.peer;
        if (to === this.self.id) {
            return;
        }

        const frame = encode({ t: "msg", target, channel, delivery, payload });
        if (this.#reconnecting) {
            // reliable waits for the resume, unreliable is just dropped
            if (delivery === "reliable" && this.#queued.length < MAX_QUEUED) {
                this.#queued.push(frame);
            }
            return;
        }
        this.#ws.send(frame);
    }

    on_message(handler: (message: IncomingMessage) => void): () => void {
        this.#message_handlers.add(handler);

        // flush anything buffered before the first listener attached
        if (this.#inbound_buffer) {
            const buffered = this.#inbound_buffer;
            this.#inbound_buffer = null;
            for (const message of buffered) {
                this.#deliver(message);
            }
        }

        return () => {
            this.#message_handlers.delete(handler);
        };
    }

    on_event(handler: (event: RoomEvent) => void): () => void {
        this.#event_handlers.add(handler);
        return () => {
            this.#event_handlers.delete(handler);
        };
    }

    leave(): void {
        if (this.#closed) {
            return;
        }
        this.#leaving = true;
        try {
            this.#ws.send(encode({ t: "leave" }));
        } catch {
            // socket already gone
        }
        this.#ws.close();
        this.#shutdown("left");
    }

    simulate_drop(): void {
        this.#lose();
    }

    link(): LinkStats {
        const samples = this.#rtt_samples;
        let jitter: number | null = null;
        if (samples.length >= 2) {
            let total = 0;
            for (let i = 1; i < samples.length; i++) total += Math.abs(samples[i]! - samples[i - 1]!);
            jitter = total / (samples.length - 1);
        }
        return {
            rtt: this.#rtt(),
            jitter,
            silent_ms: performance.now() - this.#last_heard,
            backlog_bytes: this.#reconnecting ? 0 : this.#ws.bufferedAmount
        };
    }

    peer_rtts(): ReadonlyMap<PeerID, number> {
        return this.#peer_rtts;
    }

    // median, so one slow pong doesn't move it
    #rtt(): number | null {
        if (this.#rtt_samples.length === 0) return null;
        const sorted = [...this.#rtt_samples].sort((a, b) => a - b);
        const mid = sorted.length >> 1;
        return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
    }

    #receive(data: ArrayBuffer) {
        if (this.#closed) {
            return;
        }

        const frame = parse_server_frame(new Uint8Array(data));
        if (!frame) {
            return;
        }
        this.#last_heard = performance.now();

        switch (frame.t) {
            case "msg":
                this.#on_message({
                    from: frame.from,
                    channel: frame.channel,
                    payload: frame.payload,
                    delivery: frame.delivery
                });
                break;
            case "peer-joined":
                this.#peers.set(frame.peer.id, frame.peer);
                this.#emit({ type: "peer-joined", peer: frame.peer });
                break;
            case "peer-left":
                this.#peers.delete(frame.peer_id);
                if (this.#peer_rtts.has(frame.peer_id)) {
                    const rtts = new Map(this.#peer_rtts);
                    rtts.delete(frame.peer_id);
                    this.#peer_rtts = rtts;
                }
                this.#emit({ type: "peer-left", peer_id: frame.peer_id });
                break;
            case "host-changed":
                this.#host = frame.host;
                this.#emit({ type: "host-changed", host: frame.host });
                break;
            case "peer-dropped":
                this.#emit({ type: "peer-dropped", peer_id: frame.peer_id, silent_ms: frame.silent_ms ?? 0 });
                break;
            case "peer-resumed":
                this.#emit({ type: "peer-resumed", peer_id: frame.peer_id });
                break;
            case "closed":
                this.#shutdown(frame.reason);
                break;
            case "pong":
                if (typeof frame.at === "number") {
                    this.#rtt_samples.push(performance.now() - frame.at);
                    if (this.#rtt_samples.length > RTT_SAMPLES) this.#rtt_samples.shift();
                }
                break;
            case "rtts":
                this.#peer_rtts = new Map(Object.entries(frame.rtts));
                break;
            case "welcome":
            case "resumed":
                // handshake frames, handled where the socket is opened
                break;
        }
    }

    #on_message(message: IncomingMessage) {
        if (this.#inbound_buffer) {
            this.#inbound_buffer.push(message);
            return;
        }
        this.#deliver(message);
    }

    #deliver(message: IncomingMessage) {
        for (const handler of this.#message_handlers) {
            try {
                handler(message);
            } catch (error) {
                console.error("Error in network message handler:", error);
            }
        }
    }

    #emit(event: RoomEvent) {
        for (const handler of this.#event_handlers) {
            try {
                handler(event);
            } catch (error) {
                console.error("Error in network event handler:", error);
            }
        }
    }

    #on_socket_gone(ws: WebSocket) {
        if (ws !== this.#ws) {
            return;
        }
        this.#lose();
    }

    // the connection is gone (closed, or gone silent): abandon the socket without waiting for close()
    // to finish, and resume
    #lose() {
        if (this.#closed || this.#leaving || this.#reconnecting) {
            return;
        }
        const dead = this.#ws;
        dead.onmessage = null;
        dead.onclose = null;
        dead.onerror = null;
        try {
            dead.close();
        } catch {
            // already gone
        }
        // the server holds our slot for the grace window: resume it rather than leave
        this.#reconnecting = true;
        this.#emit({ type: "reconnecting", silent_ms: performance.now() - this.#last_heard });
        void this.#resume(performance.now() + this.#grace_ms);
    }

    async #resume(deadline: number) {
        for (let attempt = 0; !this.#closed && performance.now() < deadline; attempt++) {
            const result = await this.#try_resume();
            if (result === "rejected") {
                break;
            }
            if (this.#closed) {
                result?.close();
                return;
            }
            if (result) {
                return;
            }
            const wait = RESUME_BACKOFF_MS[Math.min(attempt, RESUME_BACKOFF_MS.length - 1)]!;
            await new Promise((resolve) => setTimeout(resolve, wait));
        }
        this.#shutdown("connection-lost");
    }

    // one attempt: resolves the adopted socket, "rejected" if the slot is gone, null to retry
    #try_resume(): Promise<WebSocket | "rejected" | null> {
        return new Promise((resolve) => {
            const url = new URL(this.#url);
            url.searchParams.set("resume", this.#token);
            const ws = new WebSocket(url);
            ws.binaryType = "arraybuffer";

            ws.onmessage = (event) => {
                const frame = parse_server_frame(new Uint8Array(event.data as ArrayBuffer));
                if (frame?.t === "resumed") {
                    // left while this attempt was in flight
                    if (this.#closed) {
                        ws.onclose = null;
                        ws.close();
                        resolve(null);
                        return;
                    }
                    this.#adopt(ws, frame);
                    resolve(ws);
                } else if (frame?.t === "closed") {
                    ws.onclose = null;
                    ws.close();
                    resolve("rejected");
                }
            };
            ws.onclose = () => resolve(null);
            ws.onerror = () => resolve(null);
        });
    }

    #adopt(ws: WebSocket, resumed: Extract<ServerFrame, { t: "resumed" }>) {
        this.#ws = ws;
        this.#bind(ws);
        this.#reconnecting = false;
        this.#last_heard = performance.now();

        // catch up on who came and went while we were away
        const now = new Map(resumed.peers.map((peer) => [peer.id, peer]));
        for (const id of [...this.#peers.keys()]) {
            if (!now.has(id)) {
                this.#peers.delete(id);
                this.#emit({ type: "peer-left", peer_id: id });
            }
        }
        for (const [id, peer] of now) {
            if (!this.#peers.has(id)) {
                this.#peers.set(id, peer);
                this.#emit({ type: "peer-joined", peer });
            }
        }
        if (resumed.host !== this.#host) {
            this.#host = resumed.host;
            this.#emit({ type: "host-changed", host: resumed.host });
        }

        const queued = this.#queued;
        this.#queued = [];
        for (const frame of queued) {
            ws.send(frame);
        }
        this.#emit({ type: "reconnected" });
    }

    #shutdown(reason: RoomCloseReason) {
        if (this.#closed) {
            return;
        }
        this.#closed = true;
        clearInterval(this.#liveness);
        globalThis.removeEventListener?.("offline", this.#on_offline);
        this.#emit({ type: "closed", reason });
        this.#message_handlers.clear();
        this.#event_handlers.clear();
    }
}

export class WSNetworkEngine implements NetworkEngine {
    readonly #url: string;
    readonly #connect_timeout_ms: number;

    constructor(options: WSNetworkOptions) {
        this.#url = options.url;
        this.#connect_timeout_ms = options.connect_timeout_ms ?? DEFAULT_CONNECT_TIMEOUT_MS;
    }

    join(key: RoomKey, hello: PeerHello): Promise<NetworkRoom> {
        return new Promise<NetworkRoom>((resolve, reject) => {
            const url = new URL(this.#url);
            url.searchParams.set("world", key.world);
            url.searchParams.set("instance", key.instance);
            if (hello.username) {
                url.searchParams.set("username", hello.username);
            }
            if (hello.display_name) {
                url.searchParams.set("display_name", hello.display_name);
            }
            if (hello.id) {
                url.searchParams.set("id", hello.id);
            }

            const ws = new WebSocket(url);
            ws.binaryType = "arraybuffer";

            const timeout = setTimeout(() => {
                cleanup();
                ws.close();
                reject(new Error("timed out waiting for room welcome"));
            }, this.#connect_timeout_ms);

            const cleanup = () => {
                clearTimeout(timeout);
                ws.onmessage = null;
                ws.onclose = null;
                ws.onerror = null;
            };

            // temporarily wait for only welcome, dropping any other frames until the room accepts or rejects the connection
            ws.onmessage = (event) => {
                const frame = parse_server_frame(new Uint8Array(event.data as ArrayBuffer));
                if (!frame) {
                    return;
                }
                if (frame.t === "welcome") {
                    cleanup();
                    resolve(new WSNetworkRoom(key, this.#url, ws, frame));
                } else if (frame.t === "closed") {
                    cleanup();
                    ws.close();
                    reject(new Error(`room rejected the connection: ${frame.reason}`));
                }
            };

            ws.onclose = () => {
                cleanup();
                reject(new Error("connection closed before room welcome"));
            };
            ws.onerror = () => {
                cleanup();
                reject(new Error("connection failed before room welcome"));
            };
        });
    }
}
