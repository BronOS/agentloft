//! What each adapter's agent offers: its last `detect` answer, kept in the store, and the check that a start names
//! only what that answer listed.

use agentloft_protocol::{Detected, PluginId};

use crate::ports::Records;

/// The id every list starts with: it passes nothing to the agent (its own choice).
pub const DEFAULT: &str = "default";

/// Why a choice was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotListed {
    Model(String),
    Effort(String),
}

/// The model and effort to start with, from the adapter's last `detect`: none (or `default`) is always allowed
/// and passes nothing; a named one must be in its lists (an effort in its model's own list when that model has one),
/// and with no `detect` kept yet nothing named is.
pub fn choice(
    detected: Option<&Detected>,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<(Option<String>, Option<String>), NotListed> {
    let named = |v: Option<&str>| v.filter(|v| *v != DEFAULT).map(str::to_string);
    let (model, effort) = (named(model), named(effort));
    let listed_model = match &model {
        Some(m) => Some(
            detected.and_then(|d| d.models.iter().find(|x| &x.id == m)).ok_or_else(|| NotListed::Model(m.clone()))?,
        ),
        None => None,
    };
    if let Some(e) = &effort {
        let offered = match listed_model {
            Some(m) if !m.efforts.is_empty() => &m.efforts,
            _ => match detected {
                Some(d) => &d.efforts,
                None => return Err(NotListed::Effort(e.clone())),
            },
        };
        if !offered.iter().any(|x| &x.id == e) {
            return Err(NotListed::Effort(e.clone()));
        }
    }
    Ok((model, effort))
}

/// An adapter's kept `detect` answer.
pub fn cached(records: &dyn Records, adapter: &PluginId) -> Option<Detected> {
    records.detected(adapter).map(|(d, _)| d)
}

#[cfg(test)]
mod tests {
    use agentloft_protocol::{AgentModel, Choice};

    use super::*;

    fn c(id: &str) -> Choice {
        Choice { id: id.into(), label: id.into() }
    }

    fn detected() -> Detected {
        Detected {
            installed: true,
            version: None,
            signed_in: Some(true),
            models: vec![
                AgentModel { id: "opus".into(), label: "Opus".into(), efforts: vec![c("high"), c("max")] },
                AgentModel { id: "plain".into(), label: "Plain".into(), efforts: vec![] },
            ],
            efforts: vec![c("low"), c("high")],
            note: None,
        }
    }

    /// Only what `detect` listed reaches an adapter; none and `default` always pass, as nothing.
    #[test]
    fn an_unlisted_model_is_refused() {
        let d = detected();
        assert_eq!(choice(Some(&d), None, None), Ok((None, None)));
        assert_eq!(choice(None, Some(DEFAULT), Some(DEFAULT)), Ok((None, None)), "no detect yet: the agent's own");
        assert_eq!(choice(Some(&d), Some("opus"), Some("max")), Ok((Some("opus".into()), Some("max".into()))));
        assert_eq!(choice(Some(&d), Some("plain"), Some("low")), Ok((Some("plain".into()), Some("low".into()))));
        assert_eq!(choice(Some(&d), None, Some("high")), Ok((None, Some("high".into()))));
        assert_eq!(choice(Some(&d), Some("gpt-4"), None), Err(NotListed::Model("gpt-4".into())));
        assert_eq!(choice(Some(&d), Some("opus"), Some("low")), Err(NotListed::Effort("low".into())), "not opus's");
        assert_eq!(choice(Some(&d), None, Some("max")), Err(NotListed::Effort("max".into())));
        assert_eq!(choice(None, Some("opus"), None), Err(NotListed::Model("opus".into())), "nothing named without one");
        for bad in ["--model", "opus --effort max", "", " opus"] {
            assert!(choice(Some(&d), Some(bad), None).is_err(), "{bad:?}");
            assert!(choice(Some(&d), None, Some(bad)).is_err(), "{bad:?}");
        }
    }
}
