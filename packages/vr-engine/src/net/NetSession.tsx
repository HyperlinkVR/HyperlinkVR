import type { NetworkRoom, PeerID, PeerInfo } from "@hyperlinkvr/core";
import { useAuthSession, useNetworkEngineOptional, useSetting, useWorldMetadata, useWorldSession } from "@hyperlinkvr/react";
import {canonicalise_url} from "@hyperlinkvr/auth";
import { createContext, useContext, useEffect, useRef, useState } from "react";

import { useNavConsent } from "../engine/NavConsentGate";
import { derive_mode, type MultiplayerMode } from "./mode";

interface RoomState {
    room: NetworkRoom | null;
    peers: PeerInfo[];
    host: PeerID | null;
}

// why a shared session ended under us. there's no host migration yet, so either of these ends the
// instance for this player: the world's logic and state lived on the host's page
export type SessionEnd = "host-left" | "connection-lost";

interface NetSession extends RoomState {
    // what this session is actually running as: a shared world we couldn't join runs solo
    mode: MultiplayerMode;
    // what the world asked for (from max_players), before any fallback
    world_mode: MultiplayerMode;
    // the room join failed or timed out (or there's no network engine), so a shared world runs solo
    join_failed: boolean;
    ended: SessionEnd | null;
    // our connection dropped and is being resumed
    reconnecting: boolean;
    // when our connection actually went dead (performance.now), not when it was noticed
    reconnecting_since: number | null;
    // peers whose connection dropped, slot held while they resume
    reconnecting_peers: string[];
    // the same, with when each went dead (performance.now)
    dropped_since: Record<string, number>;
    // bumps when a client must resync from the host (it or the host reconnected, so messages may be lost)
    resync_epoch: number;
    // when our connection dropped, recent first-to-last (counted as they happen: a fast resume can be
    // over before a render sees `reconnecting`)
    drops: number[];
}

const NO_SESSION: RoomState = { room: null, peers: [], host: null };

const NetSessionContext = createContext<NetSession>({
    ...NO_SESSION, mode: "solo", world_mode: "solo", join_failed: false, ended: null, reconnecting: false, reconnecting_since: null, reconnecting_peers: [], dropped_since: {}, resync_epoch: 0, drops: []
});

// TODO: instance selection (invites etc), everyone on a world shares one for now
const DEFAULT_INSTANCE = "main";

const world_key = (url: string) => {
    try {
        return canonicalise_url(url);
    } catch {
        return url;
    }
};

export const NetSessionProvider = ({ children }: { children: React.ReactNode }) => {
    const network = useNetworkEngineOptional();
    const { url } = useWorldSession();
    const { blocked } = useNavConsent();
    const auth_session = useAuthSession();
    const username = auth_session?.username ?? null;
    const uuid = auth_session?.uuid;

    // don't announce the player into a room until they've consented to being in the world
    const world = url && !blocked ? world_key(url) : null;

    // solo vs shared is derived from max_players
    const world_mode = derive_mode(useWorldMetadata(url));
    const shared = world_mode === "shared";

    const [session, setSession] = useState<RoomState>(NO_SESSION);
    const [ended, setEnded] = useState<SessionEnd | null>(null);
    // the join never happened: no server configured, unreachable, or refused
    const [join_failed, setJoinFailed] = useState(false);
    const [reconnecting_since, setReconnectingSince] = useState<number | null>(null);
    const [dropped_since, setDroppedSince] = useState<Record<string, number>>({});
    const [resync_epoch, setResyncEpoch] = useState(0);
    const [drops, setDrops] = useState<number[]>([]);

    // a shared world we can't actually share runs solo, like a world whose metadata didn't resolve:
    // never leave a player waiting on a room that isn't coming (the local spawn waits for the room in
    // shared mode, so without this nobody would ever spawn)
    const mode: MultiplayerMode = shared && network && !join_failed ? "shared" : "solo";

    useEffect(() => {
        if (!network || !world || !shared) {
            return;
        }

        let room: NetworkRoom | null = null;
        let cancelled = false;
        let unlisten = () => {};
        setEnded(null);
        setJoinFailed(false);
        setReconnectingSince(null);
        setDroppedSince({});

        // a black-holed server can leave the join hanging rather than failing
        let gave_up = false;
        const join_timeout = setTimeout(() => {
            gave_up = true;
            console.warn(`Room join timed out after ${JOIN_TIMEOUT_MS}ms, running solo`);
            setJoinFailed(true);
        }, JOIN_TIMEOUT_MS);

        network
            .join({ world, instance: DEFAULT_INSTANCE }, { username, id: uuid })
            .then((joined) => {
                clearTimeout(join_timeout);
                if (cancelled || gave_up) {
                    joined.leave();
                    return;
                }

                room = joined;
                const original_host = joined.host();

                const sync = () => setSession({ room: joined, peers: joined.peers(), host: joined.host() });
                unlisten = joined.on_event((event) => {
                    if (event.type === "closed") {
                        setSession(NO_SESSION);
                        // our own leave() closes with "left"; anything else dropped us
                        if (event.reason !== "left") {
                            setEnded((current) => current ?? "connection-lost");
                        }
                        return;
                    }

                    const is_client = joined.self.id !== joined.host();
                    if (event.type === "reconnecting") {
                        const at = performance.now() - event.silent_ms;
                        setReconnectingSince(at);
                        setDrops((current) => [...current.filter((t) => at - t < DROP_MEMORY_MS), at]);
                        return;
                    }
                    if (event.type === "reconnected") {
                        setReconnectingSince(null);
                        // commands sent while we were disconnected are gone
                        if (is_client) setResyncEpoch((epoch) => epoch + 1);
                        sync();
                        return;
                    }
                    if (event.type === "peer-dropped") {
                        const at = performance.now() - event.silent_ms;
                        setDroppedSince((current) => event.peer_id in current ? current : { ...current, [event.peer_id]: at });
                        return;
                    }
                    if (event.type === "peer-resumed" || event.type === "peer-left") {
                        const id = event.peer_id;
                        setDroppedSince((current) => {
                            if (!(id in current)) return current;
                            const { [id]: _, ...rest } = current;
                            return rest;
                        });
                        // the host's commands while it was disconnected are gone
                        if (event.type === "peer-resumed" && event.peer_id === joined.host() && is_client) {
                            setResyncEpoch((epoch) => epoch + 1);
                        }
                    }

                    // the host only changes when the host leaves. the world's logic and state lived on
                    // its page, so nothing carries over to the new host, so end the instance (no host migration yet)
                    if (event.type === "host-changed" && event.host !== original_host) {
                        setEnded("host-left");
                        setSession(NO_SESSION);
                        joined.leave();
                        return;
                    }

                    sync();
                });
                sync();
            })
            .catch((error) => {
                clearTimeout(join_timeout);
                if (cancelled || gave_up) {
                    return;
                }
                console.error("Failed to join room, running solo", error);
                setJoinFailed(true);
            });

        return () => {
            clearTimeout(join_timeout);
            cancelled = true;
            unlisten();
            room?.leave();
            setSession(NO_SESSION);
        };
    }, [network, world, shared, username, uuid]);

    const unjoinable = join_failed || (shared && !network);
    // devtools "drop connection": simulate a blip to test reconnects
    const [drop_seq] = useSetting("devtools_drop_connection_seq");
    const last_drop_seq = useRef(drop_seq);
    useEffect(() => {
        if (drop_seq === last_drop_seq.current) return;
        last_drop_seq.current = drop_seq;
        session.room?.simulate_drop?.();
    }, [drop_seq, session.room]);

    return (
        <NetSessionContext.Provider value={{ ...session, mode, world_mode, join_failed: unjoinable, ended, reconnecting: reconnecting_since !== null, reconnecting_since, reconnecting_peers: Object.keys(dropped_since), dropped_since, resync_epoch, drops }}>
            {children}
        </NetSessionContext.Provider>
    );
};

export const useNetSession = () => useContext(NetSessionContext);

const JOIN_TIMEOUT_MS = 10_000;

// how long a connection drop is remembered (for spotting an unstable connection)
const DROP_MEMORY_MS = 120_000;

// a solo guest has no account and no room, but still needs a player id: minted once per page load
const SOLO_GUEST_ID = `guest-${crypto.randomUUID()}`;

// this player's id, never null (so null only ever means "the local player" as shorthand). in a room
// it's the peer id, which every engine and every forwarded report uses (a logged-in user's peer id is
// their account uuid). outside a room: the account uuid, or a minted id for a guest.

export const useLocalPlayerId = (): string => {
    const { room } = useNetSession();
    const uuid = useAuthSession()?.uuid ?? null;
    return room?.self.id ?? uuid ?? SOLO_GUEST_ID;
};
