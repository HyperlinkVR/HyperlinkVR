import { Container, Text } from "@react-three/uikit";
import { Activity, ArrowUpFromLine, Server, ServerOff, Timer, WifiLow, WifiOff } from "@react-three/uikit-lucide";
import type { ComponentType } from "react";
import { useRef } from "react";
import type { Group } from "three";

import type { NetStatusKey } from "../net/net_status";
import { net_status_style, useNetStatus } from "../net/net_status";
import { Layer, LayerGroup } from "../render";
import { useBodyFollow } from "./useBodyFollow";

type UIKitIcon = ComponentType<{ width?: number; height?: number; color?: string; flexShrink?: number }>;

const ICONS: Record<NetStatusKey, UIKitIcon> = {
    reconnecting: WifiOff,
    host_reconnecting: ServerOff,
    stalled: WifiLow,
    latency: Timer,
    host_latency: Server,
    congested: ArrowUpFromLine,
    unstable: Activity
};

// a comfortable focal distance, low and to the left in view (peripheral), its own panel so it never
// touches the world's hud slots
const DISTANCE = 1.5;
const OFFSET: [number, number, number] = [-0.45, -0.4, 0];
const PIXEL_SIZE = 0.0015;

// vr: connection problems on a lazily-following panel, getting more visible (then amber) as they worsen
export const NetStatusVR = () => {
    const group_ref = useRef<Group>(null);
    useBodyFollow(group_ref, DISTANCE);

    const statuses = useNetStatus();

    return (
        <group ref={group_ref}>
            <LayerGroup layers={[Layer.HUD]}>
                <group position={OFFSET}>
                    {statuses.length > 0 && (
                        <Container pixelSize={PIXEL_SIZE} anchorX="left" anchorY="top" flexDirection="column"
                            alignItems="flex-start" gap={10} pointerEvents="none" depthTest={false} depthWrite={false}>
                            {statuses.map((status) => {
                                const Icon = ICONS[status.key];
                                const style = net_status_style(status);
                                return (
                                    <Container key={status.key} flexDirection="row" alignItems="center" gap={10}
                                        backgroundColor={style.labelled ? style.backing : "rgba(0, 0, 0, 0)"}
                                        borderRadius={10} paddingX={style.labelled ? 14 : 0} paddingY={style.labelled ? 10 : 0}>
                                        <Icon width={28} height={28} color={style.color} flexShrink={0} />
                                        {style.labelled && <Text fontSize={24} color={style.color}>{status.label}</Text>}
                                    </Container>
                                );
                            })}
                        </Container>
                    )}
                </group>
            </LayerGroup>
        </group>
    );
};
