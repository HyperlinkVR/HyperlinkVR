export type PeerID = string;

export interface RoomKey {
    world: string;
    instance: string;
}

// claimed, not verified
export interface PeerHello {
    username: string | null;
    display_name?: string;
    // claimed stable account id (auth uuid); the carrier adopts it as the PeerID, or mints one
    // for guests. verification lands with the signed identity handshake.
    id?: string;
    // TODO: transmit other details like avatar etc
}

export interface PeerInfo extends PeerHello {
    id: PeerID;
    // join order, not time (for comparison)
    joined_at: number;
}

// reliable is ordered per (sender, channel). unreliable may be dropped, reordered or coalesced
export type Delivery = "reliable" | "unreliable";

export type Payload = string | Uint8Array;

export type SendTarget = { peer: PeerID } | "others" | "host";

export interface IncomingMessage {
    from: PeerID;
    channel: string;
    payload: Payload;
    delivery: Delivery;
}

export type RoomCloseReason = "left" | "connection-lost" | "rejected" | "room-closed";

export type RoomEvent =
    | { type: "peer-joined"; peer: PeerInfo }
    | { type: "peer-left"; peer_id: PeerID }
    | { type: "host-changed"; host: PeerID }
    // another peer's connection dropped / came back (its slot is held meanwhile)
    // silent_ms: how long the connection had been dead before the drop was noticed
    | { type: "peer-dropped"; peer_id: PeerID; silent_ms: number }
    | { type: "peer-resumed"; peer_id: PeerID }
    // our own connection dropped and is being resumed / was resumed
    | { type: "reconnecting"; silent_ms: number }
    | { type: "reconnected" }
    | { type: "closed"; reason: RoomCloseReason };

export interface RoomCapabilities {
    // false if unreliable sends are actually carried reliably (e.g. websocket)
    unreliable: boolean;
    max_payload_bytes?: number;
}

// how our own connection is doing
export interface LinkStats {
    // round trip to the server (smoothed), null until measured
    rtt: number | null;
    // how much the round trip swings between samples, null until measured
    jitter: number | null;
    // since anything last arrived
    silent_ms: number;
    // sent but still waiting to leave the socket
    backlog_bytes: number;
}

export interface NetworkRoom {
    readonly key: RoomKey;
    readonly self: PeerInfo;
    readonly capabilities: RoomCapabilities;

    // includes self
    peers(): PeerInfo[];

    // elected by the carrier, never the engine
    host(): PeerID;

    // never loops back to self
    send(target: SendTarget, channel: string, payload: Payload, delivery?: Delivery): void;

    // returns a function to remove the listener. messages arriving with no listener are dropped, so listen before announcing
    on_message(handler: (message: IncomingMessage) => void): () => void;

    // returns a function to remove the listener
    on_event(handler: (event: RoomEvent) => void): () => void;

    leave(): void;

    // testing: drop the connection as a network blip would (no leave), so it gets resumed
    simulate_drop?(): void;

    // for carriers that measure it
    link?(): LinkStats;

    // each peer's round trip to the server as they last reported it (includes self). replaced, not
    // mutated, when it changes
    peer_rtts?(): ReadonlyMap<PeerID, number>;
}

export interface NetworkEngine {
    // resolves once membership and host are known
    join(key: RoomKey, hello: PeerHello): Promise<NetworkRoom>;
}
