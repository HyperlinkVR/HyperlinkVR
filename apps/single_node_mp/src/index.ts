import { randomBytes, randomUUID } from "node:crypto";
import type { PeerHello, PeerID, PeerInfo, RoomKey } from "@hyperlinkvr/core";
import { WebSocket, WebSocketServer } from "ws";

import { encode, parse_client_frame, type ClientFrame, type ServerFrame } from "./protocol";


const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 8080;

const MAX_BUFFERED_BYTES = 1 << 20;

// clients ping every 2s, so this much silence means the connection is dead (a lost network often
// leaves the socket looking open for minutes)
const SILENCE_MS = 6000;
const LIVENESS_CHECK_MS = 1000;

// how long a dropped peer's slot is held for it to resume
const GRACE_MS = 20_000;

// how often each room hears everyone's round trip
const RTT_SHARE_MS = 2000;

interface Peer {
    // null while the connection is down and the slot is held
    ws: WebSocket | null;
    info: PeerInfo;
    last_heard: number;
    // as the peer last reported it
    rtt: number | null;
    token: string;
    room_key: string;
    grace_timer: ReturnType<typeof setTimeout> | null;
}

interface Room {
    peers: Map<PeerID, Peer>;
    host: PeerID;
}

const rooms = new Map<string, Room>();

// resume token -> peer
const by_token = new Map<string, Peer>();

const room_key_of = (key: RoomKey): string => `hvr-net:${key.world}#${key.instance}`;

let join_counter = 0;

// oldest join wins
const elect_host = (peers: Iterable<Peer>): PeerID => {
    let best: PeerInfo | null = null;
    for (const { info } of peers) {
        if (
            !best ||
            info.joined_at < best.joined_at ||
            (info.joined_at === best.joined_at && info.id < best.id)
        ) {
            best = info;
        }
    }
    return best!.id;
};

const send_ws = (ws: WebSocket, frame: ServerFrame): void => {
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(encode(frame));
    }
};

const send = (peer: Peer, frame: ServerFrame): void => {
    if (!peer.ws || peer.ws.readyState !== WebSocket.OPEN) {
        return;
    }
    if (
        frame.t === "msg" &&
        frame.delivery === "unreliable" &&
        peer.ws.bufferedAmount > MAX_BUFFERED_BYTES
    ) {
        return;
    }
    peer.ws.send(encode(frame));
};

const broadcast = (room: Room, frame: ServerFrame, except?: PeerID): void => {
    for (const peer of room.peers.values()) {
        if (peer.info.id !== except) {
            send(peer, frame);
        }
    }
};

// relay a message from a peer to its target(s) in the room, with the sender's id attached
const relay = (room: Room, sender: Peer, frame: Extract<ClientFrame, { t: "msg" }>): void => {
    const out: ServerFrame = {
        t: "msg",
        from: sender.info.id,
        channel: frame.channel,
        delivery: frame.delivery,
        payload: frame.payload
    };

    const target = frame.target;
    if (target === "others") {
        broadcast(room, out, sender.info.id);
        return;
    }

    const to = target === "host" ? room.host : target.peer;
    if (to === sender.info.id) {
        return;
    }
    const dest = room.peers.get(to);
    if (dest) {
        send(dest, out);
    }
};

// the peer is gone for good: free its slot, re-elect the host if needed
const depart = (peer: Peer) => {
    const room = rooms.get(peer.room_key);
    if (peer.grace_timer) {
        clearTimeout(peer.grace_timer);
        peer.grace_timer = null;
    }
    by_token.delete(peer.token);
    if (!room || room.peers.get(peer.info.id) !== peer) {
        return;
    }
    room.peers.delete(peer.info.id);
    console.log(`Peer ${peer.info.id} left room ${peer.room_key} (${room.peers.size} peers)`);

    if (room.peers.size === 0) {
        rooms.delete(peer.room_key);
        return;
    }

    broadcast(room, { t: "peer-left", peer_id: peer.info.id });

    const next_host = elect_host(room.peers.values());
    if (next_host !== room.host) {
        room.host = next_host;
        broadcast(room, { t: "host-changed", host: next_host });
    }
};

// the connection dropped without a leave: hold the slot so the peer can resume it
const hold = (peer: Peer) => {
    const room = rooms.get(peer.room_key);
    if (!room || room.peers.get(peer.info.id) !== peer) {
        return;
    }
    peer.ws = null;
    peer.grace_timer = setTimeout(() => depart(peer), GRACE_MS);
    broadcast(room, { t: "peer-dropped", peer_id: peer.info.id, silent_ms: Date.now() - peer.last_heard }, peer.info.id);
    console.log(`Peer ${peer.info.id} dropped, holding its slot for ${GRACE_MS}ms`);
};

// wire a socket to a peer's slot (a new join, or a resume)
const attach = (peer: Peer, ws: WebSocket) => {
    peer.ws = ws;
    peer.last_heard = Date.now();
    let leaving = false;

    ws.on("message", (data, is_binary) => {
        if (!is_binary || peer.ws !== ws) {
            return;
        }
        peer.last_heard = Date.now();
        const room = rooms.get(peer.room_key);
        if (!room) {
            return;
        }

        const bytes: Uint8Array = Array.isArray(data)
            ? (Buffer.concat(data as unknown as readonly Uint8Array[]) as unknown as Uint8Array)
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : (data as unknown as Uint8Array);

        const frame = parse_client_frame(bytes);
        if (!frame) {
            return;
        }

        if (frame.t === "leave") {
            leaving = true;
            ws.close();
            return;
        }

        if (frame.t === "ping") {
            peer.rtt = frame.rtt;
            send(peer, { t: "pong", at: frame.at });
            return;
        }

        relay(room, peer, frame);
    });


    ws.on("close", () => {
        // a stale socket replaced by a resume
        if (peer.ws !== ws) {
            return;
        }
        if (leaving) {
            depart(peer);
        } else {
            hold(peer);
        }
    });
    ws.on("error", () => ws.terminate());
};

const resume = (ws: WebSocket, token: string) => {
    const peer = by_token.get(token);
    const room = peer && rooms.get(peer.room_key);
    if (!peer || !room) {
        send_ws(ws, { t: "closed", reason: "rejected" });
        ws.close();
        return;
    }

    if (peer.grace_timer) {
        clearTimeout(peer.grace_timer);
        peer.grace_timer = null;
    }
    const was_away = peer.ws === null;
    // a half-open old socket loses to the resume
    const old = peer.ws;
    attach(peer, ws);
    old?.terminate();

    send(peer, { t: "resumed", peers: [...room.peers.values()].map((p) => p.info), host: room.host });
    if (was_away) {
        broadcast(room, { t: "peer-resumed", peer_id: peer.info.id }, peer.info.id);
    }
    console.log(`Peer ${peer.info.id} resumed in room ${peer.room_key}`);
};

const wss = new WebSocketServer({ port: PORT });

wss.on("connection", (ws, request) => {
    const url = new URL(request.url ?? "", "ws://fake_base");

    const resume_token = url.searchParams.get("resume");
    if (resume_token) {
        resume(ws, resume_token);
        return;
    }

    const world = url.searchParams.get("world");
    const instance = url.searchParams.get("instance");

    if (!world || !instance) {
        // no room to route to
        send_ws(ws, { t: "closed", reason: "rejected" });
        ws.close();
        return;
    }

    // TODO: identity verification
    const hello: PeerHello = {
        username: url.searchParams.get("username"),
        display_name: url.searchParams.get("display_name") ?? undefined
    };

    const key = room_key_of({ world, instance });
    let room = rooms.get(key);
    if (!room) {
        room = { peers: new Map(), host: "" };
        rooms.set(key, room);
    }

    const info: PeerInfo = {
        ...hello,
        // adopt the claimed account id as the PeerID (mint one for guests / unauthed).
        // TODO: once identities are verified, reject/replace a duplicate id instead of trusting it
        id: url.searchParams.get("id") ?? randomUUID(),
        joined_at: join_counter++
    };

    // the same id joining fresh (a reload) replaces its old slot
    const previous = room.peers.get(info.id);
    if (previous) {
        const old = previous.ws;
        previous.ws = null;
        depart(previous);
        old?.terminate();
        room = rooms.get(key) ?? { peers: new Map(), host: "" };
        rooms.set(key, room);
    }

    const peer: Peer = {
        ws: null,
        info,
        last_heard: Date.now(),
        rtt: null,
        token: randomBytes(24).toString("base64url"),
        room_key: key,
        grace_timer: null
    };
    room.peers.set(info.id, peer);
    by_token.set(peer.token, peer);
    room.host = elect_host(room.peers.values());
    attach(peer, ws);

    send(peer, {
        t: "welcome",
        self: info,
        peers: [...room.peers.values()].map((p) => p.info),
        host: room.host,
        token: peer.token,
        grace_ms: GRACE_MS
    });
    broadcast(room, { t: "peer-joined", peer: info }, info.id);

    console.log(`Peer ${info.id} joined room ${key} (${room.peers.size} peers)`);
});

const liveness = setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
        for (const peer of [...room.peers.values()]) {
            if (peer.ws && now - peer.last_heard > SILENCE_MS) {
                // gone quiet: hold the slot now rather than wait for the socket to notice. hold()
                // detaches the socket first, so its close handler ignores the terminate
                const dead = peer.ws;
                hold(peer);
                dead.terminate();
            }
        }
    }
}, LIVENESS_CHECK_MS);

const rtt_share = setInterval(() => {
    for (const room of rooms.values()) {
        if (room.peers.size < 2) continue;
        const rtts: Record<PeerID, number> = {};
        for (const peer of room.peers.values()) {
            if (peer.ws && peer.rtt !== null) rtts[peer.info.id] = peer.rtt;
        }
        broadcast(room, { t: "rtts", rtts });
    }
}, RTT_SHARE_MS);

wss.on("close", () => {
    clearInterval(liveness);
    clearInterval(rtt_share);
});

console.log(`Multiplayer server running on ws://localhost:${PORT}`);

// TODO: ratelimit
// TODO: webtransit unreliable channel
