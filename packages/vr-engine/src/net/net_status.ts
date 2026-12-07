import { useEffect, useState } from "react";

import { useNetSession } from "./NetSession";

// an outage shows once it's lasted this long (a blip doesn't flash), and is at full severity by the
// second (the server holds a dropped slot for 20s). both count from when the connection went dead,
// not from when that was noticed
const OUTAGE_SHOW_MS = 500;
const OUTAGE_FULL_MS = 12_000;

// instability: severity grows with drops in the window and decays after the last one, fading out
const UNSTABLE_MIN_DROPS = 2;
const UNSTABLE_FULL_DROPS = 8;
const UNSTABLE_WINDOW_MS = 120_000;
const UNSTABLE_CLEAR_MS = 20_000;
const UNSTABLE_FADE_MS = 4000;

export type NetStatusKey = "reconnecting" | "host_reconnecting" | "unstable";

export interface NetStatus {
    key: NetStatusKey;
    label: string;
    // 0 = only just worth showing, 1 = serious
    severity: number;
    // 0..1, for fading out as it clears
    presence: number;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

// labelled (and backed) from here up
export const NET_STATUS_LABEL_AT = 0.4;
const AMBER_FROM = 0.6;
const WHITE = [255, 255, 255];
const AMBER = [252, 211, 77];

// how a status looks at its severity: fainter and white when mild, opaque and towards amber when serious
export const net_status_style = ({ severity, presence }: NetStatus) => {
    const warmth = clamp01((severity - AMBER_FROM) / (1 - AMBER_FROM));
    const [r, g, b] = WHITE.map((channel, i) => Math.round(channel + (AMBER[i]! - channel) * warmth));
    const opacity = presence * (0.3 + 0.65 * severity);
    return {
        color: `rgba(${r}, ${g}, ${b}, ${opacity.toFixed(3)})`,
        labelled: severity >= NET_STATUS_LABEL_AT,
        backing: `rgba(0, 0, 0, ${(0.55 * presence).toFixed(3)})`
    };
};

// connection problems worth showing the player, in display order. each renderer picks its own icons
export const useNetStatus = (): NetStatus[] => {
    const { room, host, reconnecting_since, dropped_since, drops } = useNetSession();
    const host_since = room && host && room.self.id !== host ? dropped_since[host] ?? null : null;

    const now = performance.now();

    const recent = drops.filter((at) => now - at < UNSTABLE_WINDOW_MS);
    const last_drop = recent[recent.length - 1];
    const since_last_drop = last_drop === undefined ? Infinity : now - last_drop;
    const unstable = recent.length >= UNSTABLE_MIN_DROPS && since_last_drop < UNSTABLE_CLEAR_MS;

    // each outage and when it began (null when not happening)
    const outages: [NetStatusKey, number | null, string][] = [
        ["reconnecting", reconnecting_since, "Reconnecting"],
        ["host_reconnecting", reconnecting_since === null ? host_since : null, "Host reconnecting"]
    ];

    // re-render while anything is active so severities can move
    const any_active = unstable || outages.some(([, since]) => since !== null);
    const [, setTick] = useState(0);
    useEffect(() => {
        if (!any_active) return;
        const interval = setInterval(() => setTick((tick) => tick + 1), 100);
        return () => clearInterval(interval);
    }, [any_active]);

    const statuses: NetStatus[] = [];
    for (const [key, since, label] of outages) {
        if (since === null) continue;
        const elapsed = now - since;
        if (elapsed >= OUTAGE_SHOW_MS) {
            statuses.push({ key, label, severity: clamp01((elapsed - OUTAGE_SHOW_MS) / (OUTAGE_FULL_MS - OUTAGE_SHOW_MS)), presence: 1 });
        }
    }
    // add latency / packet loss here
    if (unstable) {
        const by_drops = clamp01((recent.length - 1) / (UNSTABLE_FULL_DROPS - 1));
        const settling = 1 - since_last_drop / UNSTABLE_CLEAR_MS;
        statuses.push({
            key: "unstable",
            label: "Unstable connection",
            severity: by_drops * settling,
            presence: clamp01((UNSTABLE_CLEAR_MS - since_last_drop) / UNSTABLE_FADE_MS)
        });
    }
    return statuses;
};
