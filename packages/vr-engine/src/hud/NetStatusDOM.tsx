import { Activity, ArrowUpFromLine, Server, ServerOff, Timer, WifiLow, WifiOff } from "lucide-react";

import type { NetStatusKey } from "../net/net_status";
import { net_status_style, useNetStatus } from "../net/net_status";

const ICONS: Record<NetStatusKey, typeof WifiOff> = {
    reconnecting: WifiOff,
    host_reconnecting: ServerOff,
    stalled: WifiLow,
    latency: Timer,
    host_latency: Server,
    congested: ArrowUpFromLine,
    unstable: Activity
};

// flat: connection problems, top left, getting more visible (then amber) as they get more serious
export const NetStatusDOM = () => {
    const statuses = useNetStatus();
    if (statuses.length === 0) {
        return null;
    }

    return (
        <div className="absolute top-4 left-4 z-40 flex flex-col items-start gap-2 pointer-events-none font-sans">
            {statuses.map((status) => {
                const Icon = ICONS[status.key];
                const { color, labelled, backing } = net_status_style(status);
                return (
                    <div
                        key={status.key}
                        className={`flex items-center gap-2 rounded-md transition-[background-color,color,padding] duration-300 ${labelled ? "px-2.5 py-1.5" : ""}`}
                        style={{ color, backgroundColor: labelled ? backing : "transparent" }}
                    >
                        <Icon className="w-6 h-6 shrink-0" strokeWidth={2.25} />
                        {labelled && <span className="text-sm leading-none">{status.label}</span>}
                    </div>
                );
            })}
        </div>
    );
};
