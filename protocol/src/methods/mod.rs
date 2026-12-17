//! The methods and events, one file per area. To add a method: its params and result types, a [`Method`] impl in
//! its area's file, and a line in [`registry!`] below (which feeds both the generated TS and the capability table).
//! The daemon then refuses to start without a handler for it (`Router::missing`).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::event::EventInfo;
use crate::method::MethodInfo;

mod access;
mod agents;
mod client;
mod layout;
mod overlay;
mod project;
mod settings;
mod state;
mod system;
mod terminal;

pub use access::*;
pub use agents::*;
pub use client::*;
pub use layout::*;
pub use overlay::*;
pub use project::*;
pub use settings::*;
pub use state::*;
pub use system::*;
pub use terminal::*;

/// A project's id, minted by the daemon.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct ProjectId(pub String);

/// A terminal's id, minted by the daemon from a counter in its store: stable across daemon restarts and never reused
/// on an install.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct TerminalId(pub u32);

/// A guest's id, minted when an invite is redeemed.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct GuestId(pub String);

/// An owner device's id. The device behind the local token file is always `local` ("This computer").
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct DeviceId(pub String);

impl DeviceId {
    /// The trusted device: the holder of the local token file.
    pub const LOCAL: &'static str = "local";

    pub fn local() -> DeviceId {
        DeviceId(Self::LOCAL.to_string())
    }
}

/// An invite's id; not its secret.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
pub struct InviteId(pub String);

/// The result of a method that answers nothing but success.
#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct Empty {}

// ---- the registry ---------------------------------------------------------------------------------------

/// Lists every method and event once. `methods` feeds the generated `Methods` map and the capability table,
/// `events` the `Events` map and the table's event section; `types` lists every type the TS file declares (a
/// method's params or result, or an event's data, missing here fails the `every_method_type_is_declared` or
/// `every_event_type_is_declared` test, so the list cannot fall behind).
macro_rules! registry {
    (methods: [$($m:ty),* $(,)?], events: [$($e:ty),* $(,)?], types: [$($t:ty),* $(,)?] $(,)?) => {
        /// Every method, in registry order.
        pub fn all_methods() -> Vec<MethodInfo> {
            vec![$(MethodInfo::of::<$m>()),*]
        }

        /// Every event, in registry order.
        pub fn all_events() -> Vec<EventInfo> {
            vec![$(EventInfo::of::<$e>()),*]
        }

        /// The TS declaration of every protocol type, in registry order.
        pub(crate) fn ts_declarations(cfg: &ts_rs::Config) -> Vec<(String, String)> {
            vec![$((<$t as TS>::name(cfg), <$t as TS>::decl(cfg))),*]
        }
    };
}

registry! {
    methods: [
        Ping,
        SystemFonts,
        StateSync,
        ProjectAdd,
        ProjectUpdate,
        ProjectRemove,
        TerminalOpen,
        TerminalOpenEntry,
        TerminalClose,
        TerminalRestart,
        TerminalRename,
        TerminalAttach,
        TerminalDetach,
        TerminalViewport,
        TerminalInput,
        TerminalFit,
        ClientAppearance,
        SettingsSet,
        AccessInvite,
        AccessRevokeInvite,
        AccessRemoveGuest,
        AccessRemoveDevice,
        AccessPairLink,
        AccessWindowTicket,
        AccessApprove,
        LayoutMove,
        LayoutRename,
        LayoutDissolve,
        OverlayOpen,
        OverlayClose,
        FrameSet,
        FramePress,
        AgentsList,
        DaemonStop,
    ],
    events: [
        ProjectChanged,
        ProjectRemoved,
        LayoutChanged,
        TerminalChanged,
        TerminalSize,
        SettingsChanged,
        AccessChanged,
        FrameEvent,
    ],
    types: [
        serde_json::Value,
        ProjectId,
        TerminalId,
        GuestId,
        DeviceId,
        InviteId,
        Empty,
        PingParams,
        PingResult,
        SystemFontsResult,
        StateSyncParams,
        StateSnapshot,
        ProjectColor,
        ProjectInfo,
        ProjectAddParams,
        ProjectUpdateParams,
        ProjectRemoveParams,
        ProjectRemovedData,
        Launch,
        TabKind,
        TabState,
        TabInfo,
        TerminalOpenParams,
        TerminalOpenResult,
        TerminalOpenEntryParams,
        TerminalOpenEntryResult,
        TerminalCloseParams,
        TerminalRestartParams,
        TerminalRenameParams,
        TerminalAttachParams,
        TerminalAttachResult,
        TerminalDetachParams,
        TerminalViewportParams,
        TerminalInputParams,
        TerminalFitParams,
        TerminalFitResult,
        TerminalSizeData,
        ClientAppearanceParams,
        Theme,
        Scheme,
        CloseOnExit,
        MenuScope,
        MenuEntry,
        Settings,
        SettingChange,
        ScopeKind,
        InviteExpiry,
        DeviceInfo,
        GuestInfo,
        InviteInfo,
        AccessInfo,
        AccessInviteParams,
        AccessInviteResult,
        AccessRevokeInviteParams,
        AccessRemoveGuestParams,
        AccessRemoveDeviceParams,
        AccessPairLinkParams,
        AccessPairLinkResult,
        AccessWindowTicketResult,
        Approve,
        AccessApproveParams,
        AccessApproveResult,
        RedeemKind,
        RedeemRequest,
        RedeemResponse,
        NodeId,
        EntryId,
        Axis,
        Split,
        Group,
        Item,
        Top,
        Docked,
        Opener,
        Overlay,
        Layout,
        ProjectLayout,
        LayoutItem,
        Side,
        Zone,
        MoveTo,
        LayoutRefusal,
        LayoutChangedData,
        LayoutMoveParams,
        LayoutRenameParams,
        LayoutDissolveParams,
        LayoutResult,
        OverlayOpenParams,
        OverlayOpenResult,
        OverlayCloseParams,
        FrameSetParams,
        FramePressParams,
        AgentsListResult,
        CoreIcon,
        Button,
        FrameBy,
        Frame,
        FrameWhat,
        FrameEventData,
        AgentId,
        Choice,
        AgentModel,
        AgentInfo,
        EntryPlace,
        Shortcut,
        Preset,
        KeyPreset,
        WhenAppQuits,
        crate::envelope::PrincipalKind,
        crate::envelope::ErrorCode,
        crate::envelope::WireError,
        crate::envelope::ClientMessage,
        crate::envelope::ServerMessage,
    ],
}
