use super::reason::{Facts, Reach};
use super::*;

/// The commands are these texts and no others: what the person read is what runs, whatever anybody sends.
#[test]
fn the_makers_commands_are_fixed() {
    let line = |id: &str| known(&AgentId(id.into())).map(|k| k.line(None));
    assert_eq!(line("claude").as_deref(), Some("curl -fsSL https://claude.ai/install.sh | bash"));
    let codex = "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh";
    assert_eq!(line("codex").as_deref(), Some(codex));
    for other in ["", "Claude", "claude ", "claude;id", "test.agent", "../claude"] {
        assert_eq!(line(other), None, "{other:?}");
    }
    for k in &KNOWN {
        assert!(k.line.contains(k.url) && k.url.starts_with("https://"), "{}", k.id);
        assert_eq!(k.from(), k.url[8..].split('/').next().unwrap());
    }
}

/// As its bundled adapter's manifest names each: the agent, its label and its program.
#[test]
fn what_is_known_fits_the_bundled_adapters() {
    for k in &KNOWN {
        let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled").join(k.plugin).join("plugin.json");
        let m: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap();
        let agent = &m["contributes"]["agent"];
        assert_eq!((&agent["id"], &agent["label"]), (&k.id.into(), &k.label.into()));
        assert!(m["capabilities"]["run"].as_array().unwrap().contains(&k.program.into()), "{}", k.id);
        if let Some(file) = k.sign_in_file {
            assert!(agent["home"]["link"].as_array().unwrap().contains(&format!("~/{file}").into()), "{file}");
        }
    }
}

/// The line is one argument of the shell: it is never put together with anything else.
#[test]
fn the_line_reaches_the_person_s_shell_whole() {
    let line = "curl 'x' | sh";
    for (shell, runs) in [("/bin/zsh", "/bin/zsh"), ("/usr/bin/fish", "/usr/bin/fish"), ("/bin/tcsh", "/bin/sh")] {
        let argv = argv(shell, line);
        assert_eq!((argv[0].as_str(), argv[3].as_str(), argv[4].as_str()), ("/bin/sh", runs, line));
        assert!(!argv[2].contains("curl"));
    }
}

#[test]
fn the_reason_is_what_the_daemon_found() {
    use InstallTrouble::*;
    let well = Facts { code: Some(0), curl: true, free: Some(u64::MAX), reach: Reach::Yes };
    for (facts, trouble) in [
        (well, NotFound),
        (Facts { code: Some(1), ..well }, Other),
        (Facts { code: None, ..well }, Other),
        (Facts { code: Some(137), curl: false, ..well }, NoMemory),
        // A pipe whose curl is missing or did not reach the site ends well.
        (Facts { curl: false, reach: Reach::No, ..well }, NoCurl),
        (Facts { reach: Reach::No, ..well }, Unreachable),
        (Facts { reach: Reach::Declined, ..well }, Declined),
        (Facts { free: Some(10_000_000), code: Some(1), ..well }, DiskFull),
        (Facts { free: None, ..well }, NotFound),
    ] {
        assert_eq!(facts.trouble(), trouble, "{facts:?}");
    }
}

#[test]
fn a_package_s_command_is_the_system_s_own() {
    let dir = tempfile::tempdir().unwrap();
    let path = [dir.path().to_path_buf()];
    assert_eq!(reason::package_line(&path, "curl"), None);
    for (program, line) in [("apk", "apk add curl"), ("pacman", "pacman -S curl"), ("apt", "apt install curl")] {
        let file = dir.path().join(program);
        std::fs::write(&file, "").unwrap();
        std::fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        assert!(reason::package_line(&path, "curl").unwrap().ends_with(line), "{program}");
    }
}

#[test]
fn the_path_line_fits_the_shell() {
    assert_eq!(path_line("/bin/bash"), r#"echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc"#);
    assert!(path_line("/bin/zsh").ends_with("~/.zshrc"));
    assert!(path_line("/bin/sh").ends_with("~/.profile"));
    assert_eq!(path_line("/usr/bin/fish"), "fish_add_path ~/.local/bin");
}

/// Only the file the bundled adapter's agent keeps its sign-in in is linked before it is there.
#[test]
fn only_the_sign_in_file_is_linked_before_it_is_there() {
    use std::os::unix::fs::PermissionsExt as _;
    let home = tempfile::tempdir().unwrap();
    let link = |plugin: &str, path: &str| sign_in_link(&PluginId(plugin.into()), path, home.path());
    assert_eq!(link("agentloft.codex", "~/.codex/plugins"), None);
    assert_eq!(link("someone.codex", "~/.codex/auth.json"), None);
    assert!(!home.path().join(".codex").exists());
    assert_eq!(link("agentloft.codex", "~/.codex/auth.json"), Some(home.path().join(".codex/auth.json")));
    let folder = std::fs::metadata(home.path().join(".codex")).unwrap();
    assert_eq!(folder.permissions().mode() & 0o777, 0o700);
}

/// A test daemon without a stand-in installs nothing, so no test can reach a maker's site; a person's daemon has none.
#[test]
fn a_test_daemon_never_runs_a_maker_s_installer() {
    use crate::plugins::knobs::Knobs;
    assert_eq!(stand_in(&Knobs::default()).ok(), Some(None), "the maker's own");
    assert!(stand_in(&Knobs::parse("{}").unwrap()).is_err());
    let given = Knobs::parse(r#"{"installer": {"program": "/x", "url": "file:///y"}}"#).unwrap();
    assert_eq!(stand_in(&given).ok().flatten().map(|s| s.program.clone()), Some("/x".into()));
}

fn job(nr: u64, known: &'static Known, state: InstallState) -> Job {
    Job {
        nr,
        known,
        project: ProjectId("p".into()),
        by: Identity::LocalShell,
        size: (80, 24),
        colours: Colours::default(),
        state,
        tab: None,
        exit: None,
        since: None,
        slow: false,
        trouble: None,
        help: None,
    }
}

/// Those that waited have their turn, but where the person closed the tab of one that ran or had failed.
#[test]
fn the_end_of_a_job_leaves_the_others_their_turn() {
    use InstallState as S;
    for (state, why, left) in [
        (S::Running, End::Closed, 0),
        (S::Installed, End::Closed, 1),
        (S::Installed, End::Opened, 1),
        (S::Failed, End::Instead, 1),
        (S::Failed, End::Closed, 0),
        (S::Running, End::NotStarted, 0),
    ] {
        let first = job(1, &KNOWN[0], state);
        let mut inner = Inner { jobs: vec![first.clone(), job(2, &KNOWN[1], S::Next)], ..Inner::default() };
        inner.end(&first, why);
        assert_eq!(inner.jobs.len(), left, "{state:?} {why:?}");
        assert!(inner.jobs.iter().all(|j| j.known == &KNOWN[1]));
        inner.end(&first, why);
        assert_eq!(inner.jobs.len(), left, "one that is over is over");
    }
}

/// What was begun for a job ends that job alone: not the next install of the same agent, nor the next run in its tab.
#[test]
fn an_end_is_its_own_job_s_alone() {
    let id = TerminalId(7);
    let old = Job { tab: Some((id, 1)), ..job(1, &KNOWN[0], InstallState::Installed) };
    for new in [
        job(2, &KNOWN[0], InstallState::Next),
        Job { tab: Some((TerminalId(8), 1)), ..job(2, &KNOWN[0], InstallState::Running) },
        Job { tab: Some((id, 2)), ..job(1, &KNOWN[0], InstallState::Running) },
    ] {
        let mut inner = Inner { jobs: vec![new], ..Inner::default() };
        inner.end(&old, End::Opened);
        assert_eq!(inner.jobs.len(), 1, "{:?}", inner.jobs);
    }
}

/// One whose tab was closed holds the next until it has stopped, and the person hears so when that takes long.
#[tokio::test]
async fn the_next_waits_for_a_closed_one_to_stop() {
    let (gone, exit) = tokio::sync::watch::channel(None);
    let installs = Installs::default();
    let first = Job { exit: Some(exit), ..job(1, &KNOWN[0], InstallState::Running) };
    installs.lock().jobs.push(first.clone());
    installs.end(&first, End::Closed);
    let said = installs.stopped(Duration::from_millis(20)).await.unwrap_err();
    assert!(said.0.message.contains("Claude Code is still being stopped"), "{}", said.0.message);
    let (waited, _) = tokio::join!(installs.stopped(Duration::from_secs(20)), async { gone.send(Some(None)) });
    assert!(waited.is_ok());
    assert!(installs.lock().stopping.is_empty());
    // One that ended by itself holds nobody.
    let (_, ended) = tokio::sync::watch::channel(Some(Some(0)));
    let failed = Job { exit: Some(ended), ..job(2, &KNOWN[0], InstallState::Failed) };
    installs.lock().jobs.push(failed.clone());
    installs.end(&failed, End::Closed);
    assert!(installs.lock().stopping.is_empty());
}

/// Every bundled adapter is known here: an answer of one that does not say whether its agent is signed in is no yes
/// (`detect::is_signed_in`), and its programs are found in `~/.local/bin`.
#[test]
fn every_bundled_adapter_is_known() {
    let mut adapters = Vec::new();
    for dir in std::fs::read_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled")).unwrap() {
        let Ok(text) = std::fs::read_to_string(dir.unwrap().path().join("plugin.json")) else { continue };
        let m: serde_json::Value = serde_json::from_str(&text).unwrap();
        if m["contributes"]["agent"].is_object() {
            adapters.push(PluginId(m["id"].as_str().unwrap().into()));
        }
    }
    assert!(adapters.len() >= 2, "{adapters:?}");
    assert!(adapters.iter().all(|a| of_plugin(a).is_some()), "{adapters:?}");
}
