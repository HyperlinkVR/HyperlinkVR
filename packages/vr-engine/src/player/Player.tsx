import { useAuthSession, useMessageEngine, useSetting, useWorldSession } from "@hyperlinkvr/react";
import { PlayerMonitorSchema } from "@hyperlinkvr/vr-engine-schemas";
import { Text } from "@react-three/drei";
import { XROrigin } from "@react-three/xr";
import { Suspense, useCallback, useEffect, useImperativeHandle, useMemo, useRef } from "react";
import { ExtrudeGeometry, Group, Shape } from "three";



import { useSessionMode } from "../../../react/src/contexts/SessionMode";
import { useWebSDKMessaging } from "../contexts";
import type { ExpressionMouth } from "../contexts/PlayerExpressionContext";
import { PlayerExpressionProvider, usePlayerExpression } from "../contexts/PlayerExpressionContext";
import { PlayerGadgetsProvider } from "../contexts/PlayerGadgetsContext";
import { Gadgets } from "../gadgets";
import { BodyHUD } from "../hud/BodyHUD";
import { FlatHUD } from "../hud/FlatHUD";
import { HeadHUD } from "../hud/HeadHUD";
import { NetStatusVR } from "../hud/NetStatusIndicators";
import { OriginHUD } from "../hud/OriginHUD";
import { FlatHandsPublisher } from "../input/impl/flat/hands";
import { FlatLocomotion } from "../input/impl/flat/locomotion";
import { XRHandsPublisher } from "../input/impl/xr/hands";
import { XRLocomotion } from "../input/impl/xr/locomotion";
import { XRSystemInput } from "../input/impl/xr/system_input";
import { register_input_monitor, unregister_input_monitor } from "../monitors/input_monitor_registry";
import { SPAWN_CHANNEL } from "../net/command_bus";
import { useLocalPlayerId, useNetSession } from "../net/NetSession";
import { Layer, LayerGroup } from "../render";
import { useWorldLoadingStateStore } from "../stores/WorldLoadingStateStore";
import { usePlayerPresenceStore } from "./presence_store";
import { Avatar } from "./Avatar";
import { FlatCameraRig } from "./FlatCameraRig";
import { KeyboardSlot } from "./KeyboardSlot";
import { mark_player_teleported, set_local_player_id, set_local_player_origin } from "./player_position_registry";
import { PlayerKinematics } from "./PlayerKinematics";
import { QuickMenu } from "./QuickMenu";
import { useIsSeated } from "./seating";
import { LOCAL_PLAYER_SUBJECT } from "./subject";
import { Vignette } from "./Vignette";
import { WristWatch } from "./WristWatch";
import { request_watch_modal } from "./watch_event_bus";

const MouthTest = ({
    mouth_name,
    position
}: {
    mouth_name: ExpressionMouth;
    position: [number, number, number];
}) => {
    const { set_mouth } = usePlayerExpression();

    return (
        <group
            name="MouthTest"
            position={position}
            onClick={() => set_mouth(mouth_name)}>
            <mesh name="MouthTestPlane">
                <planeGeometry args={[0.3, 0.3]} />
                <meshBasicMaterial
                    color="white"
                    transparent
                    opacity={0.5}
                    side={2}
                />
            </mesh>

            <Text
                name="MouthTestText"
                position={[0, 0, 0.01]}
                fontSize={0.05}
                color="black"
                anchorX="center"
                anchorY="middle">
                {mouth_name}
            </Text>
        </group>
    );
};

const ExpressionTest = () => {
    const [show_expression_test] = useSetting("debug_show_expression_ui");

    if (!show_expression_test) {
        return null;
    }

    return (
        <group name="ExpressionTest">
            <Text
                position={[0, 2, -1]}
                fontSize={0.1}
                color="white"
                anchorX="center"
                anchorY="middle">
                Mouth Expression Test
            </Text>
            <MouthTest mouth_name="default" position={[-0.5, 1.5, -1]} />
            <MouthTest mouth_name="big_smile" position={[0, 1.5, -1]} />
            <MouthTest mouth_name="wobbly_frown" position={[0.5, 1.5, -1]} />
        </group>
    );
};

const PlayspaceMarker = () => {
    const [visible] = useSetting("playspace_marker");

    const arrow_geometry = useMemo(() => {
        const shape = new Shape()

        const width = 0.1
        const shaft_length = 0.1
        const head_length = 0.05

        const half_width = width / 2

        // back edge
        shape.moveTo(-half_width, shaft_length)
        shape.lineTo(half_width, shaft_length)

        // to shaft base
        shape.lineTo(half_width, 0)

        // to arrowhead base
        shape.lineTo(half_width, 0)

        // to arrowhead tip
        shape.lineTo(0, -head_length)

        // mirror to other side of arrowhead
        shape.lineTo(-half_width, 0)
        shape.lineTo(-half_width, 0)
        shape.closePath()

        const thickness = 0.04
        const extrude_settings = {
            depth: thickness,
            bevelEnabled: true,
            bevelSize: 0.01,
            bevelThickness: 0.01,
            bevelSegments: 1
        }

        const geom = new ExtrudeGeometry(shape, extrude_settings)

        geom.rotateX(Math.PI / 2)
        geom.translate(0, thickness / 2, 0)

        return geom
    }, [])

    if (!visible) {
        return null;
    }

    return (
        <LayerGroup layers={[Layer.HUD]} position={[0,0.01,0]} name="PlayspaceMarker">
            <mesh geometry={arrow_geometry}>
                <meshBasicMaterial color="green" transparent opacity={0.15} />
            </mesh>
        </LayerGroup>
    );
}

export const Player = ({ ref = null, can_move = true }: { ref?: React.Ref<Group>; can_move?: boolean }) => {
    const origin_ref = useRef<Group>(null);
    useImperativeHandle(ref, () => origin_ref.current!);

    // the origin is a different object per mode (XROrigin in vr, a plain group in flat), so switching
    // mode (which happens when you click in) swaps in a fresh origin at 0,0. carry the old one's
    // placement over, or the switch silently undoes wherever the world put the player (spawn teleport)
    const last_origin = useRef<Group | null>(null);
    const attach_origin = useCallback((node: Group | null) => {
        if (node && last_origin.current && last_origin.current !== node) {
            node.position.copy(last_origin.current.position);
            node.rotation.copy(last_origin.current.rotation);
        }
        if (node) {
            last_origin.current = node;
        }
        origin_ref.current = node;
    }, []);

    const session_mode = useSessionMode();

    // expose the origin group for synchronous per-frame readers (e.g. seek).
    // keyed on session_mode because the vr/flat rigs are different elements
    useEffect(() => {
        set_local_player_origin(origin_ref.current);
        return () => set_local_player_origin(null);
    }, [session_mode]);

    const {on_action, emit_event, connected} = useWebSDKMessaging();
    const messenger = useMessageEngine();
    const {id: tab_id} = useWorldSession();
    // the local player's id as every engine knows it: the peer id in a room (what the host stamps
    // on forwarded reports), else the account uuid, null for a solo guest
    const local_id = useLocalPlayerId();
    const { mode: net_mode, room, ended: session_ended } = useNetSession();
    const auth_session = useAuthSession();
    const in_room = room !== null;

    // publish it so report_outbox can stamp who caused each report (e.player in shared worlds)
    useEffect(() => {
        set_local_player_id(local_id);
        return () => set_local_player_id(null);
    }, [local_id]);

    const seated = useIsSeated();

    const world_ready = useWorldLoadingStateStore((store) => store.world_ready);
    const synced_with_host = useWorldLoadingStateStore((store) => store.synced_with_host);
    const spawned_for_world = useRef(false);
    const joined_for_page = useRef(false);
    const entered_for_world = useRef(false);
    const entered = usePlayerPresenceStore((store) => store.entered);
    const spawned = usePlayerPresenceStore((store) => store.spawned);
    const set_spawned = usePlayerPresenceStore((store) => store.set_spawned);
    const is_shared_client = !!room && room.self.id !== room.host();

    // the local player's arrival, as the world's page hears it (players.on_join / on_spawn / on_enter).
    // in a shared world a client's page doesn't run the world, the host's does: the host learns a
    // client joined from the room itself, and the client announces its spawn and enter to the host,
    // which raises them on its page as remote events

    // join: the earliest moment, as soon as the page can hear it. in a shared world, once we're in the
    // room (so it carries our peer id), or the session failed and we're running solo
    useEffect(() => {
        if (!connected) {
            // a new page (navigation, reload) hears it again
            joined_for_page.current = false;
            return;
        }
        if (joined_for_page.current || is_shared_client) {
            return;
        }
        if (net_mode === "shared" && !in_room && !session_ended) {
            return;
        }
        joined_for_page.current = true;
        try {
            emit_event({
                type: "HVRSDK_PLAYER_JOINED",
                id: local_id,
                username: auth_session?.username ?? null,
                account_id: auth_session?.uuid ?? null
            });
        } catch (error) {
            console.warn("Failed to emit player join event", error);
        }
    }, [connected, is_shared_client, net_mode, in_room, session_ended, emit_event, local_id, auth_session]);

    // spawn: the world has loaded and we have a body that can be placed, even behind the play overlay,
    // so a world teleporting us here has us in place before we look
    useEffect(() => {
        if (!world_ready) {
            // re-arm for the next world
            spawned_for_world.current = false;
            entered_for_world.current = false;
            set_spawned(false);
            return;
        }

        // only emit the spawn event once per world load, and only if we are connected and have a valid origin ref
        if (spawned_for_world.current || !connected || !origin_ref.current) {
            return;
        }

        // in a shared world, hold the spawn until we're in the room so it carries our peer id (what every
        // other engine and every forwarded report knows us by), not the pre-join uuid/null. if the session
        // fails outright, spawn anyway so the world still starts
        if (net_mode === "shared" && !in_room && !session_ended) {
            return;
        }

        if (is_shared_client) {
            // once we hold the host's world and it has loaded (not off a world_ready left over from our
            // page running the world solo before the room joined). our page's new-document reset can
            // still land after this, but it leaves a spawned shared client where the host put it
            if (!synced_with_host) {
                return;
            }
            spawned_for_world.current = true;
            set_spawned(true);
            room!.send("host", SPAWN_CHANNEL, JSON.stringify({ event: "spawn", mode: session_mode }), "reliable");
            return;
        }

        spawned_for_world.current = true;
        set_spawned(true);
        try {
            emit_event({
                type: "HVRSDK_PLAYER_SPAWNED",
                id: local_id,
                username: auth_session?.username ?? null,
                account_id: auth_session?.uuid ?? null,
                mode: session_mode
            });
        } catch (error) {
            console.warn("Failed to emit player spawn event", error);
        }
    }, [world_ready, synced_with_host, connected, session_mode, emit_event, local_id, net_mode, room, in_room, session_ended, auth_session, is_shared_client, set_spawned]);

    // enter: spawned, and nothing in the way (the host app's play overlay is gone). entered stays true
    // across worlds, so arriving somewhere new mid-session enters as soon as we spawn
    useEffect(() => {
        if (!spawned || !entered || entered_for_world.current) {
            return;
        }
        entered_for_world.current = true;

        if (is_shared_client) {
            room!.send("host", SPAWN_CHANNEL, JSON.stringify({ event: "enter", mode: session_mode }), "reliable");
            return;
        }
        try {
            emit_event({ type: "HVRSDK_PLAYER_ENTERED", id: local_id, mode: session_mode });
        } catch (error) {
            console.warn("Failed to emit player enter event", error);
        }
    }, [spawned, entered, is_shared_client, room, session_mode, emit_event, local_id]);

    useEffect(() => {
        // TODO: these ignore target username on the message and assume its for us, nothing to do rn but just remember this is the case when multiplayer happens

        const unlisten_get_pos = on_action("HVRSDK_PLAYER_GET_POSITION", (message, reply) => {
            if (!origin_ref.current) {
                reply({
                    for: "HVRSDK_PLAYER_GET_POSITION",
                    error: "Player origin not available"
                });
                return;
            }

            const pos = origin_ref.current.position;
            const yaw = origin_ref.current.rotation.y;
            reply({
                for: "HVRSDK_PLAYER_GET_POSITION",
                position: [pos.x, pos.y, pos.z],
                yaw
            });
        });

        const unlisten_teleport_to = on_action("HVRSDK_PLAYER_TELEPORT_TO", (message, reply) => {
            if (!origin_ref.current) {
                reply({
                    for: "HVRSDK_PLAYER_TELEPORT_TO",
                    error: "Player origin not available"
                });
                return;
            }

            // TODO: optional (maybe default) fade out and in, will at least do vignette for now but would help to have them differentiate between teleporting and lag!
            const pos = message.position;
            const yaw = message.yaw;

            if (pos !== undefined) {
                origin_ref.current.position.set(pos[0], pos[1], pos[2]);
            }

            if (yaw !== undefined) {
                origin_ref.current.rotation.y = yaw;
            }
            mark_player_teleported();

            const new_pos = origin_ref.current.position;
            const new_yaw = origin_ref.current.rotation.y;

            reply({
                for: "HVRSDK_PLAYER_TELEPORT_TO",
                new_position: [new_pos.x, new_pos.y, new_pos.z],
                new_yaw
            });
        });

        const unlisten_send_to_world = on_action("HVRSDK_PLAYER_SEND_TO_WORLD", async (message, reply) => {
            // verify url
            try {
                new URL(message.url);
            } catch (e) {
                reply({
                    for: "HVRSDK_PLAYER_SEND_TO_WORLD",
                    error: `Invalid URL: ${message.url}`
                });
                return;
            }

            // prompt behaviours:
            // - show = always show a prompt
            // - try_skip = try to skip the prompt if possible (same origin/trust check to implement) but otherwise show it
            // - skip_or_fail = skip the prompt if possible, but if it cannot be skipped then auto-fail

            // TODO: implement other prompt behaviours, show is the only one implemented for now

            const permitted = await request_watch_modal<boolean | null>("world_navigate_modal", { url: message.url }, null);

            if (permitted) {
                // ask the background to send them there
                messenger.send({
                    action: "HVR_NAVIGATE",
                    url: message.url,
                    tab: tab_id
                }).then(() => reply({
                    // chance they might never get this, but it's not their problem at that point, the new page will load
                    for: "HVRSDK_PLAYER_SEND_TO_WORLD",
                    going: true
                })).catch((err) => {
                    reply({
                        for: "HVRSDK_PLAYER_SEND_TO_WORLD",
                        error: err.message || "Failed to send player to world"
                    });
                });
            } else {
                // denied or dismissed
                reply({
                    for: "HVRSDK_PLAYER_SEND_TO_WORLD",
                    going: false
                });
            }
        });

        const unlisten_add_monitor = on_action("HVRSDK_PLAYER_ADD_MONITOR", (message, reply) => {
            const {success, data} = PlayerMonitorSchema.safeParse(message.monitor);
            if (!success) {
                console.error("Failed to parse player monitor", message.monitor);
                reply({
                    for: "HVRSDK_PLAYER_ADD_MONITOR",
                    error: "Failed to parse player monitor"
                });
                return;
            }

            const registered = register_input_monitor(LOCAL_PLAYER_SUBJECT, data);
            if (!registered) {
                reply({
                    for: "HVRSDK_PLAYER_ADD_MONITOR",
                    error: "Monitor was rejected: it has no binding id or reports nothing"
                });
                return;
            }

            reply({
                for: "HVRSDK_PLAYER_ADD_MONITOR",
                success: true,
                monitor_id: data.binding!.id!
            });
        });

        const unlisten_remove_monitor = on_action("HVRSDK_PLAYER_REMOVE_MONITOR", (message, reply) => {
            const removed = unregister_input_monitor(message.monitor_id);

            // the sdk drops its own bookkeeping regardless of the outcome, so an
            // unknown id is reported but is not treated as a failure worth retrying
            reply({
                for: "HVRSDK_PLAYER_REMOVE_MONITOR",
                success: true,
                was_registered: removed
            });
        });

        return () => {
            unlisten_get_pos();
            unlisten_teleport_to();
            unlisten_send_to_world();
            unlisten_add_monitor();
            unlisten_remove_monitor();
        }
    }, []);

    return (
        <group name="Player">
            <PlayerExpressionProvider>
                <PlayerGadgetsProvider>
                    <Suspense fallback={null}> {/* TODO: can have a little fallback avatar while it loads, just a gray or translucent placeholder akin to vrchat */}
                        <Avatar />
                    </Suspense>

                    <WristWatch />

                    <PlayerKinematics />

                    <Gadgets />

                    {session_mode === "vr" ? (
                        <>
                            <Vignette />
                            <XROrigin ref={attach_origin}>
                                <XRHandsPublisher />
                                <ExpressionTest />
                                <OriginHUD />
                                <KeyboardSlot />
                                <QuickMenu />
                                <PlayspaceMarker/>
                            </XROrigin>
                            <BodyHUD />
                            <HeadHUD />
                            <NetStatusVR />
                            <XRSystemInput />
                            {can_move && !seated && <XRLocomotion origin={origin_ref} />}
                        </>
                    ) : (
                        <>
                            <group ref={attach_origin} name="FlatOrigin">
                                <FlatHandsPublisher />
                                <FlatCameraRig origin={origin_ref} />
                                <ExpressionTest />
                                <QuickMenu />
                            </group>
                            <FlatHUD />
                            {can_move && !seated && <FlatLocomotion origin={origin_ref} />}
                        </>
                    )}
                </PlayerGadgetsProvider>
            </PlayerExpressionProvider>
        </group>
    );
};
