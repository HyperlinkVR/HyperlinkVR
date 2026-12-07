import type { LinkStats, PeerID } from "@hyperlinkvr/core";
import { useEffect, useState } from "react";

import { useNetSession } from "./NetSession";

export interface NetLink {
    // our own connection, null outside a room (or on a carrier that doesn't measure)
    self: LinkStats | null;
    // each peer's round trip to the server as they last reported it (includes self, but `self.rtt` is
    // fresher). total delay between two players is roughly the sum of theirs
    peers: ReadonlyMap<PeerID, number>;
}

const NO_PEERS: ReadonlyMap<PeerID, number> = new Map();

// connection figures, sampled every `interval_ms` while in a room
export const useNetLink = (interval_ms = 500): NetLink => {
    const { room } = useNetSession();

    const [, setTick] = useState(0);
    useEffect(() => {
        if (!room) return;
        const interval = setInterval(() => setTick((tick) => tick + 1), interval_ms);
        return () => clearInterval(interval);
    }, [room, interval_ms]);

    return {
        self: room?.link?.() ?? null,
        peers: room?.peer_rtts?.() ?? NO_PEERS
    };
};
