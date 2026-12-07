import type { Delivery, Payload, PeerID, PeerInfo, RoomCloseReason, SendTarget } from "./network";

// client -> server
export type ClientFrame =
    | { t: "msg"; target: SendTarget; channel: string; delivery: Delivery; payload: Payload }
    | { t: "leave" }
    // liveness, answered with a pong echoing `at`. rtt: our measured round trip, shared with the room
    | { t: "ping"; at: number; rtt: number | null };

// server -> client
export type ServerFrame =
    // token: secret for resuming this slot after a dropped connection, within grace_ms
    | { t: "welcome"; self: PeerInfo; peers: PeerInfo[]; host: PeerID; token: string; grace_ms: number }
    // reply to a resume: the room as it is now
    | { t: "resumed"; peers: PeerInfo[]; host: PeerID }
    // a peer's connection dropped; its slot is held for the grace window. silent_ms: how long it had
    // already been quiet
    | { t: "peer-dropped"; peer_id: PeerID; silent_ms: number }
    | { t: "peer-resumed"; peer_id: PeerID }
    | { t: "peer-joined"; peer: PeerInfo }
    | { t: "peer-left"; peer_id: PeerID }
    | { t: "host-changed"; host: PeerID }
    | { t: "msg"; from: PeerID; channel: string; delivery: Delivery; payload: Payload }
    | { t: "pong"; at: number }
    // every peer's reported round trip
    | { t: "rtts"; rtts: Record<PeerID, number> }
    | { t: "closed"; reason: RoomCloseReason };
