import {useRef} from "react";
import type {Group} from "three";

import {HUDSurface, hud_vr_pixel_size, HUD_VR_DISTANCE} from "./HUDSurface";
import {Layer, LayerGroup} from "../render";
import {useBodyFollow} from "./useBodyFollow";

export const BodyHUD = () => {
    const group_ref = useRef<Group>(null);
    useBodyFollow(group_ref, HUD_VR_DISTANCE);

    return (
        <group ref={group_ref}>
            <LayerGroup layers={[Layer.HUD]}>
                <HUDSurface anchor="body" pixel_size={hud_vr_pixel_size()} />
            </LayerGroup>
        </group>
    );
};
