//! `access.*`: devices, guests and invites (foundations §2). Inviting a guest who can only watch is any owner device's
//! right; pairing a device widens access, so only the trusted device or the local shell may. Secrets travel once, in
//! a link's fragment, and the daemon keeps only their hashes.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{DeviceId, Empty, GuestId, InviteId, ProjectId, TerminalId};
use crate::capability::{Capability, Target};
use crate::event::Event;
use crate::method::Method;

/// Which of its project's tabs a guest sees.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ScopeKind {
    /// Every tab, and tabs opened later.
    All,
    /// Only the tabs listed.
    Only,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum InviteExpiry {
    Hour,
    Day,
    Week,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: DeviceId,
    pub name: String,
    pub trusted: bool,
    pub online: bool,
    /// RFC 3339; `null` when never seen.
    pub last_seen: Option<String>,
    /// When it was paired, RFC 3339, for the list to show as the browser counts days. The daemon always sends it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub paired_at: Option<String>,
    /// Let in from elsewhere, or by a link made for another client, and not yet seen by the owner's other clients:
    /// each of their windows says so, until `access.deviceSeen`.
    #[serde(default)]
    pub announced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct GuestInfo {
    pub id: GuestId,
    pub name: String,
    pub project: ProjectId,
    pub scope: ScopeKind,
    /// The tabs a guest with scope `only` sees; empty for `all`.
    pub tabs: Vec<TerminalId>,
    pub online: bool,
    /// RFC 3339: when the invite was redeemed.
    pub since: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct InviteInfo {
    pub id: InviteId,
    pub project: ProjectId,
    pub name: String,
    pub scope: ScopeKind,
    pub tabs: Vec<TerminalId>,
    /// RFC 3339.
    pub expires_at: String,
}

/// Who can reach this agentloft: the owner's devices, the guests and the invites not yet used.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
pub struct AccessInfo {
    pub devices: Vec<DeviceInfo>,
    pub guests: Vec<GuestInfo>,
    pub invites: Vec<InviteInfo>,
}

// ---- access.invite --------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AccessInviteParams {
    pub project: ProjectId,
    /// Who the invite is for; shown in the guest list and the access log.
    pub name: String,
    pub scope: ScopeKind,
    /// The tabs for scope `only`; must be empty for `all`.
    pub tabs: Vec<TerminalId>,
    pub expires: InviteExpiry,
    /// From a desktop window signed in by a ticket: the one-time approval the app's own connection got after the person
    /// allowed it (`access.approve`). Ignored elsewhere.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub approval: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AccessInviteResult {
    pub invite: InviteId,
    /// The one-time link, with the secret in its fragment. Shown once: the daemon keeps only a hash.
    pub link: String,
    /// RFC 3339.
    pub expires_at: String,
}

pub struct AccessInvite;

impl Method for AccessInvite {
    const NAME: &'static str = "access.invite";
    const DOC: &'static str = "Invite a guest who can watch one project's tabs: a one-time link that expires.";
    const CAPABILITY: Capability = Capability::AccessInvite;
    type Params = AccessInviteParams;
    type Result = AccessInviteResult;
    fn target(params: &AccessInviteParams) -> Target {
        Target::Project(params.project.clone())
    }
}

// ---- revoking -----------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AccessRevokeInviteParams {
    pub invite: InviteId,
}

pub struct AccessRevokeInvite;

impl Method for AccessRevokeInvite {
    const NAME: &'static str = "access.revokeInvite";
    const DOC: &'static str = "Revoke an invite not yet used; guests it already made stay.";
    const CAPABILITY: Capability = Capability::AccessNarrow;
    type Params = AccessRevokeInviteParams;
    type Result = Empty;
    fn target(_: &AccessRevokeInviteParams) -> Target {
        Target::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AccessRemoveGuestParams {
    pub guest: GuestId,
}

pub struct AccessRemoveGuest;

impl Method for AccessRemoveGuest {
    const NAME: &'static str = "access.removeGuest";
    const DOC: &'static str = "Remove a guest: its windows are closed at once and its link stops working.";
    const CAPABILITY: Capability = Capability::AccessNarrow;
    type Params = AccessRemoveGuestParams;
    type Result = Empty;
    fn target(_: &AccessRemoveGuestParams) -> Target {
        Target::None
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AccessRemoveDeviceParams {
    pub device: DeviceId,
}

pub struct AccessRemoveDevice;

impl Method for AccessRemoveDevice {
    const NAME: &'static str = "access.removeDevice";
    const DOC: &'static str =
        "Remove a paired device: its windows are closed at once. This computer cannot be removed.";
    const CAPABILITY: Capability = Capability::AccessNarrow;
    type Params = AccessRemoveDeviceParams;
    type Result = Empty;
    fn target(_: &AccessRemoveDeviceParams) -> Target {
        Target::None
    }
}

pub struct AccessDeviceSeen;

impl Method for AccessDeviceSeen {
    const NAME: &'static str = "access.deviceSeen";
    const DOC: &'static str =
        "The person saw that a client was let in: no window says so any more. Not for that client itself.";
    const CAPABILITY: Capability = Capability::AccessNarrow;
    type Params = AccessRemoveDeviceParams;
    type Result = Empty;
    fn target(_: &AccessRemoveDeviceParams) -> Target {
        Target::None
    }
}

// ---- access.pairLink --------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AccessPairLinkParams {
    /// For another client (a browser or an app somewhere else): the link starts as links for others do and is good for
    /// 10 minutes. Without it, for a browser on this computer: `http://localhost`, 2 minutes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client: Option<bool>,
    /// From a desktop window signed in by a ticket: the one-time approval for `pair` (`access.approve`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub approval: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AccessPairLinkResult {
    /// The one-time sign-in link, with the secret in its fragment.
    pub link: String,
    /// The link as a QR code, for another client: a string per row, `1` a dark square. No quiet zone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub qr: Option<Vec<String>>,
    /// RFC 3339.
    pub expires_at: String,
}

pub struct AccessPairLink;

impl Method for AccessPairLink {
    const NAME: &'static str = "access.pairLink";
    const DOC: &'static str =
        "A one-time link that signs a browser or an app in as the owner (`aloft open`, `aloft link`).";
    const CAPABILITY: Capability = Capability::AccessWiden;
    type Params = AccessPairLinkParams;
    type Result = AccessPairLinkResult;
    fn target(_: &AccessPairLinkParams) -> Target {
        Target::None
    }
}

// ---- access.windowTicket, access.approve ------------------------------------------------------------------------

/// A one-time ticket a desktop window sends in `hello` in place of a credential.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AccessWindowTicketResult {
    pub ticket: String,
    /// RFC 3339.
    pub expires_at: String,
}

pub struct AccessWindowTicket;

impl Method for AccessWindowTicket {
    const NAME: &'static str = "access.windowTicket";
    const DOC: &'static str =
        "A one-time ticket that signs one desktop window in as this device, for the app's own connection.";
    const CAPABILITY: Capability = Capability::AccessWiden;
    type Params = Empty;
    type Result = AccessWindowTicketResult;
    fn target(_: &Empty) -> Target {
        Target::None
    }
}

/// What a person allowed in the system's own dialog.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Approve {
    /// Pairing a device, or opening sign-in on this machine.
    Pair,
    /// Inviting a guest into this project, to watch these tabs, with a link good for this long: what the dialog said,
    /// compared whole with the `access.invite` call (`tabs` as a set). The guest's name is not part of it.
    Invite { project: ProjectId, scope: ScopeKind, tabs: Vec<TerminalId>, expires: InviteExpiry },
    /// Installing or updating a staged plugin: the stage and the manifest the dialog worded, the fate of data kept
    /// from another source, the project it is turned on in and whether it takes over kinds of file, each as the dialog
    /// said it; compared whole with the `plugin.approve` call's own `oldData`, `enableIn` and `openTypes`.
    #[serde(rename_all = "camelCase")]
    Install {
        stage: crate::plugin::StageId,
        manifest_hash: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        old_data: Option<crate::plugin::OldDataChoice>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        enable_in: Option<ProjectId>,
        /// `false`: it takes over no kind of file. Absent, the dialog said which ones it does.
        #[serde(default = "crate::plugin::yes")]
        #[ts(optional, as = "Option<bool>")]
        open_types: bool,
    },
    /// Saving a setting that grants (a folder, a program, a host): compared whole with the `plugin.settings.grant` call.
    SettingsGrant {
        plugin: crate::plugin::PluginId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        project: Option<ProjectId>,
        key: String,
        value: serde_json::Value,
    },
    /// Letting a project show files from this folder outside it, or (`change`) also change them.
    Folder { project: ProjectId, folder: String, change: bool },
    /// Changing the daemon's network settings from `was` to exactly `settings`: none once somebody changed them between.
    Network { was: super::NetworkSettings, settings: super::NetworkSettings },
    /// Letting a project's guests see a plugin.
    Visibility { plugin: crate::plugin::PluginId, project: ProjectId },
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct AccessApproveParams {
    pub what: Approve,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AccessApproveResult {
    /// Spent by one `access.pairLink` or `access.invite` for exactly what was allowed.
    pub approval: String,
    /// RFC 3339.
    pub expires_at: String,
}

pub struct AccessApprove;

impl Method for AccessApprove {
    const NAME: &'static str = "access.approve";
    const DOC: &'static str =
        "After the person allowed it in a system dialog: a one-time approval for a desktop window's widening call.";
    const CAPABILITY: Capability = Capability::AccessWiden;
    type Params = AccessApproveParams;
    type Result = AccessApproveResult;
    fn target(_: &AccessApproveParams) -> Target {
        Target::None
    }
}

// ---- POST /auth/redeem ---------------------------------------------------------------------------------------

/// Which one-time secret is redeemed: a pairing link's (`aloft open`) or an invite's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RedeemKind {
    Pair,
    Invite,
}

/// The body of `POST /auth/redeem` (`Content-Type: application/json`, at most 1 KiB): the secret from a link's
/// fragment. This route is not a protocol method: it runs before any principal exists (ADR 0020), and its errors are
/// HTTP statuses with an empty body:
/// - `400`: the body is not this JSON;
/// - `403`: the `Host` or `Origin` is not the daemon's own;
/// - `404`: the secret is unknown, used, expired or revoked (the same bytes for each);
/// - `413`: the body is over 1 KiB;
/// - `415`: the body is not `application/json`;
/// - `429`: too many redeem attempts for now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct RedeemRequest {
    pub kind: RedeemKind,
    pub secret: String,
}

/// `200` from `POST /auth/redeem`: the credential the client keeps (in `localStorage`, under its role's key) and
/// sends in `hello`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RedeemResponse {
    pub credential: String,
}

// ---- events -------------------------------------------------------------------------------------------------

pub struct AccessChanged;

impl Event for AccessChanged {
    const TOPIC: &'static str = "access.changed";
    const DOC: &'static str = "Devices, guests or invites changed, or one came online or went offline.";
    const CAPABILITY: Capability = Capability::AccessRead;
    type Data = AccessInfo;
    fn target(_: &AccessInfo) -> Target {
        Target::None
    }
}
