//! `plugin.picture`: a token for one of a plugin's preview images (ADR 0074).

use agentloft_protocol::{ErrorCode, PluginPicture, PluginPictureResult, PluginSource, WireError, reason};
use futures_util::FutureExt;

use super::files::blocking;
use super::storage::manager;
use crate::plugins::ports::Registry as _;
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add_later::<PluginPicture>(Limit::DEFAULT, |s, call, p| {
        let s = s.clone();
        async move {
            let none =
                || WireError::new(ErrorCode::Failed, "the plugin has no such picture").because(reason::NOT_FOUND);
            let m = manager(&s).map_err(HandlerError)?;
            let waiting = || m.bundled_waiting().into_iter().find(|b| b.id == p.plugin).map(|b| b.path);
            let package = m.package_dir(&p.plugin).or_else(waiting).ok_or_else(|| HandlerError(none()))?;
            let linked = m.row(&p.plugin).is_some_and(|r| matches!(r.source, PluginSource::Linked { .. }));
            let file = m.pictures.file(package, linked, p.kind);
            let file = blocking(move || Ok(file.bytes().is_some().then_some(file))).await.map_err(HandlerError)?;
            let file = file.ok_or_else(|| HandlerError(none()))?;
            let now = tokio::time::Instant::now();
            let token = s.transfers.pictures.mint(call.connection, &call.outbox, file, now).map_err(HandlerError)?;
            Ok(PluginPictureResult { token })
        }
        .boxed()
    });
}
