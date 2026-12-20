//! The dated agent table and the argv builder. Only ids listed here ever reach a command line.
//!
//! Table of 2026-12-17. Claude: aliases and flag names from `claude --help` (`--model`, `--effort` with low, medium,
//! high, xhigh, max). Codex: models and their efforts from `codex debug models` (the models it lists),
//! flags from `codex --help` (`-m`, `-c`).

use agentloft_protocol::{AgentId, AgentInfo, AgentModel, AgentState, Choice, PluginId};

/// What was not in the table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotListed {
    Agent,
    Model,
    Effort,
}

const DEFAULT: &str = "default";

type Efforts = &'static [(&'static str, &'static str)];
type ModelRow = (&'static str, &'static str, Efforts);
type EffortFlag = fn(&str) -> Vec<String>;

const CLAUDE_EFFORTS: &[(&str, &str)] =
    &[("low", "Low"), ("medium", "Medium"), ("high", "High"), ("xhigh", "Extra high"), ("max", "Max")];
const CLAUDE_MODELS: &[(&str, &str)] =
    &[("fable", "Fable"), ("opus", "Opus"), ("sonnet", "Sonnet"), ("haiku", "Haiku")];

const CODEX_UP_TO_XHIGH: &[(&str, &str)] =
    &[("low", "Low"), ("medium", "Medium"), ("high", "High"), ("xhigh", "Extra high")];
const CODEX_UP_TO_MAX: &[(&str, &str)] =
    &[("low", "Low"), ("medium", "Medium"), ("high", "High"), ("xhigh", "Extra high"), ("max", "Max")];
const CODEX_UP_TO_ULTRA: &[(&str, &str)] = &[
    ("low", "Low"),
    ("medium", "Medium"),
    ("high", "High"),
    ("xhigh", "Extra high"),
    ("max", "Max"),
    ("ultra", "Ultra"),
];
const CODEX_UP_TO_PERSISTENT: &[(&str, &str)] = &[
    ("low", "Low"),
    ("medium", "Medium"),
    ("high", "High"),
    ("xhigh", "Extra high"),
    ("max", "Max"),
    ("ultra", "Ultra"),
    ("persistent", "Persistent"),
];

/// Model id, label and the efforts it offers.
const CODEX_MODELS: &[ModelRow] = &[
    ("gpt-6.3-astra", "GPT-6.3 Astra", CODEX_UP_TO_PERSISTENT),
    ("gpt-6.2-sol", "GPT-6.2 Sol", CODEX_UP_TO_ULTRA),
    ("gpt-6.2-astra", "GPT-6.2 Astra", CODEX_UP_TO_ULTRA),
    ("gpt-6-astra", "GPT-6 Astra", CODEX_UP_TO_ULTRA),
    ("gpt-6.1-sol", "GPT-6.1 Sol", CODEX_UP_TO_ULTRA),
    ("gpt-6.1-terra", "GPT-6.1 Terra", CODEX_UP_TO_ULTRA),
    ("gpt-6-sol", "GPT-6 Sol", CODEX_UP_TO_ULTRA),
    ("gpt-6-luna", "GPT-6 Luna", CODEX_UP_TO_MAX),
    ("gpt-5.6-sol", "GPT-5.6 Sol", CODEX_UP_TO_ULTRA),
    ("gpt-5.6-terra", "GPT-5.6 Terra", CODEX_UP_TO_ULTRA),
    ("gpt-5.6-luna", "GPT-5.6 Luna", CODEX_UP_TO_MAX),
    ("gpt-5.5", "GPT-5.5", CODEX_UP_TO_XHIGH),
];

fn choices(list: &[(&str, &str)]) -> Vec<Choice> {
    std::iter::once(Choice { id: DEFAULT.into(), label: "Default".into() })
        .chain(list.iter().map(|(id, label)| Choice { id: (*id).into(), label: (*label).into() }))
        .collect()
}

/// "Default" first, offering the agent's own efforts (`agent_efforts`), then each listed model.
fn models(list: &[ModelRow], agent_efforts: Efforts) -> Vec<AgentModel> {
    std::iter::once(AgentModel { id: DEFAULT.into(), label: "Default".into(), efforts: choices(agent_efforts) })
        .chain(list.iter().map(|(id, label, efforts)| AgentModel {
            id: (*id).into(),
            label: (*label).into(),
            efforts: choices(efforts),
        }))
        .collect()
}

/// Claude, then codex.
pub fn list() -> Vec<AgentInfo> {
    let claude_models: Vec<ModelRow> = CLAUDE_MODELS.iter().map(|(id, label)| (*id, *label, CLAUDE_EFFORTS)).collect();
    vec![
        AgentInfo {
            id: AgentId("claude".into()),
            plugin: PluginId("agentloft.claude".into()),
            label: "Claude".into(),
            mark: "C".into(),
            state: AgentState::Ready,
            version: None,
            note: None,
            checked_at: None,
            refuses: Vec::new(),
            isolated: false,
            replies: false,
            efforts: choices(CLAUDE_EFFORTS),
            models: models(&claude_models, CLAUDE_EFFORTS),
        },
        AgentInfo {
            id: AgentId("codex".into()),
            plugin: PluginId("agentloft.codex".into()),
            label: "Codex".into(),
            mark: "X".into(),
            state: AgentState::Ready,
            version: None,
            note: None,
            checked_at: None,
            refuses: Vec::new(),
            isolated: false,
            replies: false,
            efforts: choices(CODEX_UP_TO_MAX),
            models: models(CODEX_MODELS, CODEX_UP_TO_MAX),
        },
    ]
}

/// The command line for a listed choice. `None` and "default" pass nothing; anything not listed is refused.
pub fn argv(agent: &str, model: Option<&str>, effort: Option<&str>) -> Result<Vec<String>, NotListed> {
    let all = list();
    let info = all.iter().find(|a| a.id.0 == agent).ok_or(NotListed::Agent)?;
    let model = model.filter(|m| *m != DEFAULT);
    let effort = effort.filter(|e| *e != DEFAULT);
    let offered = match model {
        Some(m) => &info.models.iter().find(|x| x.id == m).ok_or(NotListed::Model)?.efforts,
        None => &info.efforts,
    };
    let model = model.map(|m| info.models.iter().find(|x| x.id == m).map(|x| x.id.clone()).ok_or(NotListed::Model));
    let effort = effort.map(|e| offered.iter().find(|x| x.id == e).map(|x| x.id.clone()).ok_or(NotListed::Effort));
    let mut out = vec![agent_program(&info.id.0)];
    let (model_flag, effort_flag): (&[&str], EffortFlag) = match agent {
        "claude" => (&["--model"], |e| vec!["--effort".into(), e.into()]),
        _ => (&["-m"], |e| vec!["-c".into(), format!("model_reasoning_effort={e}")]),
    };
    if let Some(m) = model {
        out.extend(model_flag.iter().map(|f| f.to_string()));
        out.push(m?);
    }
    if let Some(e) = effort {
        out.extend(effort_flag(&e?));
    }
    Ok(out)
}

fn agent_program(id: &str) -> String {
    id.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_listed_choices_build() {
        let agents = list();
        assert_eq!(agents.iter().map(|a| a.id.0.as_str()).collect::<Vec<_>>(), ["claude", "codex"]);
        for a in &agents {
            assert_eq!(a.efforts[0].id, "default");
            assert_eq!(a.models[0].id, "default");
            for m in &a.models {
                assert_eq!(m.efforts[0].id, "default");
                for e in &m.efforts {
                    let v = argv(&a.id.0, Some(&m.id), Some(&e.id)).unwrap();
                    let mut want = vec![a.id.0.clone()];
                    let (mf, ef) = if a.id.0 == "claude" { ("--model", "--effort") } else { ("-m", "-c") };
                    if m.id != "default" {
                        want.extend([mf.into(), m.id.clone()]);
                    }
                    if e.id != "default" {
                        want.push(ef.into());
                        want.push(if ef == "-c" { format!("model_reasoning_effort={}", e.id) } else { e.id.clone() });
                    }
                    assert_eq!(v, want);
                }
            }
            assert_eq!(argv(&a.id.0, None, None).unwrap(), vec![a.id.0.clone()]);
            for e in &a.efforts {
                assert!(argv(&a.id.0, None, Some(&e.id)).is_ok());
            }
            assert_eq!(argv(&a.id.0, Some("nope"), None), Err(NotListed::Model));
            assert_eq!(argv(&a.id.0, None, Some("nope")), Err(NotListed::Effort));
            for bad in ["--model", "-x", "opus --effort max", "a b", ""] {
                assert!(argv(&a.id.0, Some(bad), None).is_err());
                assert!(argv(&a.id.0, None, Some(bad)).is_err());
            }
        }
        assert_eq!(argv("gemini", None, None), Err(NotListed::Agent));
        assert_eq!(argv("claude -x", None, None), Err(NotListed::Agent));
        // An effort the chosen model does not offer is refused, not swapped.
        assert_eq!(argv("codex", Some("gpt-6-luna"), Some("ultra")), Err(NotListed::Effort));
        assert_eq!(argv("codex", Some("gpt-5.5"), Some("max")), Err(NotListed::Effort));
        assert_eq!(
            argv("codex", Some("gpt-5.5"), Some("high")).unwrap(),
            ["codex", "-m", "gpt-5.5", "-c", "model_reasoning_effort=high"]
        );
        assert_eq!(
            argv("claude", Some("opus"), Some("max")).unwrap(),
            ["claude", "--model", "opus", "--effort", "max"]
        );
    }
}
