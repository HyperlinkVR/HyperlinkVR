import { useMessageEngine, useSetting } from "@hyperlinkvr/react";
import type { SettingKeyReturning, WindowIntent } from "@hyperlinkvr/types";
import { FlatSettingWidget, ToggleSwitch } from "@hyperlinkvr/ui-dom/settings";
import { WATCH_UI_HEIGHT, WATCH_UI_WIDTH } from "@hyperlinkvr/watch-ui";
import { Earth, MailSearch, Trophy, UserKey, Watch } from "lucide-react";
import { ToolDeviceProfileEmulation } from "./components/ToolEmulatedProfile";


const bg = new URL("../../node_modules/@hyperlinkvr/assets/bg.webp", import.meta.url).href;

const ToolGroup = ({
    title,
    children
}: {
    title: string;
    children: React.ReactNode;
}) => {
    return (
        <div className="flex flex-col gap-3">
            <h2 className="text-white text-xl font-title font-light">
                {title}
            </h2>
            <div className="flex flex-col gap-2 p-4 bg-black/20 rounded-md backdrop-blur-md border border-white/20">
                {children}
            </div>
        </div>
    );
};

const ToolButton = ({
    label,
    on_click
}: {
    label: string | React.ReactNode;
    on_click: () => void;
}) => {
    return (
        <button
            className="text-gray-300 px-4 py-2 bg-blue-600 rounded-lg hover:not-disabled:bg-blue-700 transition text-lg font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:bg-gray-600 flex justify-center items-center gap-3"
            onClick={on_click}>
            {label}
        </button>
    );
};

// const ToolMessengerButton = ({
//     label,
//     message
// }: {
//     label: string;
//     message: Message;
// }) => {
//     const messenger = useMessageEngine();
//
//     const handle_click = () => {
//         messenger.send(message);
//     };
//
//     return <ToolButton label={label} on_click={handle_click} />;
// };

const ToolWindowButton = ({
    label,
    intent,
    args,
    width,
    height
}: {
    label: string | React.ReactNode;
    intent: WindowIntent;
    args?: Record<string, any>;
    width: number;
    height: number;
}) => {
    const messenger = useMessageEngine();

    const handle_click = () => {
        messenger.send({
            action: "HVR_CREATE_WINDOW",
            intent,
            args,
            type: "popup",
            width,
            height
        });
    };

    return <ToolButton label={label} on_click={handle_click} />;
};

const ToolSettingSwitch = ({
    label,
    setting_key
}: {
    label: string;
    setting_key: SettingKeyReturning<boolean>
}) => {
    const [enabled, setEnabled] = useSetting(setting_key);

    return (
        <ToggleSwitch
            value={enabled}
            on_change={setEnabled}
            label={label}
        />
    );
};

const NetworkTools = () => {
    const [mode] = useSetting("devtools_network_mode");
    const [drop_seq, setDropSeq] = useSetting("devtools_drop_connection_seq");

    return (
        <>
            <FlatSettingWidget setting_key="devtools_network_mode" />
            <ToolSettingSwitch label="Show multiplayer overlay" setting_key="devtools_show_net_overlay" />
            {/* tests reconnects: drops the socket without leaving (websocket mode only) */}
            <ToolButton label="Drop connection" on_click={() => setDropSeq(drop_seq + 1)} />

            {/* simulated conditions only apply to the local carrier, not a real socket */}
            {mode === "local" && (
                <>
                    <FlatSettingWidget setting_key="devtools_network_latency" />
                    <FlatSettingWidget setting_key="devtools_network_jitter" />
                    <FlatSettingWidget setting_key="devtools_network_drop" />
                </>
            )}
        </>
    );
};

const ToolSettingInput = ({
    label,
    setting_key
}: {
    label: string;
    setting_key: SettingKeyReturning<string>
}) => {
    const [value, setValue] = useSetting(setting_key);

    return (
        <div className="flex flex-col gap-1">
            <label className="text-white text-sm font-light">{label}</label>
            <input
                type="text"
                value={value}
                onChange={(e) => setValue(e.target.value)}
                className="px-3 py-2 rounded-md bg-black/20 border border-white/20 text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
        </div>
    );
};

export const DevToolsPage = () => {
    return (
        <main
            className="text-white w-full min-h-screen bg-cover bg-center bg-fixed font-sans"
            style={{ backgroundImage: `url(${bg})` }}>
            <div className="w-full min-h-screen p-6 bg-black/50 backdrop-blur-md">
                <h1 className="text-4xl font-bold font-title">
                    HyperlinkVR DevTools
                </h1>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mt-8">
                    <ToolGroup title="Generators">
                        <h3 className="text-white text-lg font-title font-light">
                            World authoring
                        </h3>

                        <ToolWindowButton
                            label={<>
                                <Earth />
                                Open world metadata generator
                            </>}
                            intent="DEVTOOLS_FORM"
                            args={{
                                schema: "WorldMetadata",
                                format: "json",
                                filename: "hvr-world"
                            }}
                            width={400}
                            height={800}
                        />

                        <h3 className="text-white text-lg font-title font-light mt-4">
                            Authentication hosts
                        </h3>

                        <ToolWindowButton
                            label={<>
                                <UserKey />
                                Open auth manifest generator
                            </>}
                            intent="DEVTOOLS_FORM"
                            args={{
                                schema: "AuthManifest",
                                format: "json",
                                filename: "auth-manifest"
                            }}
                            width={400}
                            height={800}
                        />

                        <h3 className="text-white text-lg font-title font-light mt-4">
                            Service hosts
                        </h3>

                        <ToolWindowButton
                            label={<>
                                <Trophy />
                                Open featured worlds generator
                            </>}
                            intent="DEVTOOLS_FORM"
                            args={{
                                schema: "FeaturedWorlds",
                                format: "json",
                                filename: "featured-worlds"
                            }}
                            width={800}
                            height={600}
                        />
                    </ToolGroup>

                    <ToolGroup title="UI Inspector">
                        <ToolWindowButton
                            label={<>
                                <Watch />
                                Open watch UI
                            </>}
                            intent="DEVTOOLS_WATCH_UI"
                            width={WATCH_UI_WIDTH + 50}
                            height={WATCH_UI_HEIGHT + 100}
                        />
                    </ToolGroup>

                    <ToolGroup title="Diagnostics">
                        <ToolWindowButton
                            label={<>
                                <MailSearch />
                                Open message spy
                            </>}
                            intent="DEVTOOLS_SPY"
                            width={1000}
                            height={640}
                        />
                    </ToolGroup>

                    <ToolGroup title="Input Interception">
                        <ToolSettingSwitch
                            label="Debug click points"
                            setting_key="debug_clicks"
                        />
                    </ToolGroup>

                    <ToolGroup title="Raycasts (VR)">
                        <ToolSettingSwitch
                            label="Show touch rays"
                            setting_key="debug_touch"
                        />
                        <ToolSettingSwitch
                            label="Show controller ray hits"
                            setting_key="debug_ray_hits"
                        />
                    </ToolGroup>

                    <ToolGroup title="Scene Debug">
                        <ToolSettingSwitch
                            label="Show lights"
                            setting_key="debug_lights"
                        />
                        <ToolSettingSwitch
                            label="Show groups"
                            setting_key="debug_groups"
                        />
                        <ToolSettingSwitch
                            label="Show colliders"
                            setting_key="debug_colliders"
                        />
                        <ToolSettingSwitch
                            label="Show re-renders"
                            setting_key="debug_rerenders"
                        />
                    </ToolGroup>

                    <ToolGroup title="Photo Mode">
                        <ToolSettingSwitch
                            label="Enable photo mode (flat only)"
                            setting_key="devtools_flat_photo_mode"
                        />
                    </ToolGroup>

                    <ToolGroup title="Multiplayer">
                        <NetworkTools />
                    </ToolGroup>

                    <ToolGroup title="Performance">
                        <ToolDeviceProfileEmulation />
                    </ToolGroup>

                    <ToolGroup title="Hypergram">
                        <ToolSettingInput label="API base override (leave blank to use login host's as usual)" setting_key="devtools_hypergram_override" />
                    </ToolGroup>

                    <ToolGroup title="Expressions">
                        <ToolSettingSwitch
                            label="Show expression test UI"
                            setting_key="debug_show_expression_ui"
                        />
                    </ToolGroup>

                    <ToolGroup title="Danger Zone">
                        <ToolSettingSwitch label="Allow remote worlds to load local network assets (dangerous)" setting_key="devtools_dangerously_allow_localhost_fetch" />
                    </ToolGroup>
                </div>
            </div>
        </main>
    );
};
