use super::*;
use crate::auth::testdir::TestDir;
use crate::plugins::procs::env::write_executable;

/// A folder with `bin/claude` and `bin/tool` (programs), `bin/plain` (not executable) and `project/bin/claude` (a planted one in
/// a project folder, which is fenced).
struct World {
    dir: TestDir,
}

impl World {
    fn new() -> World {
        let dir = TestDir::new();
        for d in ["bin", "project/bin", "opt"] {
            std::fs::create_dir_all(dir.path().join(d)).unwrap();
        }
        write_executable(&dir.path().join("bin/claude"), "#!/bin/sh\n");
        write_executable(&dir.path().join("project/bin/claude"), "#!/bin/sh\n");
        write_executable(&dir.path().join("opt/kite"), "#!/bin/sh\n");
        write_executable(&dir.path().join("bin/tool"), "#!/bin/sh\n");
        std::fs::write(dir.path().join("bin/plain"), "").unwrap();
        World { dir }
    }

    fn p(&self, rel: &str) -> PathBuf {
        self.dir.path().join(rel)
    }

    /// An adapter approved to run `claude`, `plain`, the absolute `opt/kite` and whatever its `cli` setting grants,
    /// with the project's bin first on the PATH.
    fn grant(&self) -> RunGrant {
        RunGrant {
            run: vec!["claude".into(), "plain".into(), self.p("opt/kite").display().to_string(), "$setting:cli".into()],
            settings: vec!["tool".into()],
            login_path: vec![self.p("project/bin"), self.p("bin")],
            fenced: vec![self.p("project")],
            home_env: Some("CODEX_HOME".into()),
        }
    }
}

fn argv(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

fn env(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
    pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

#[test]
fn a_listed_program_starts_by_its_real_path_never_from_a_project() {
    let w = World::new();
    let ok = check(argv(&["claude", "--model", "x"]), env(&[("CLAUDE_X", "1")]), &w.grant()).unwrap();
    let real = std::fs::canonicalize(w.p("bin/claude")).unwrap();
    assert_eq!(ok.argv, argv(&[&real.display().to_string(), "--model", "x"]), "the project's planted one is skipped");
    assert_eq!(ok.env, env(&[("CLAUDE_X", "1")]));
    let kite = check(argv(&[&w.p("opt/kite").display().to_string()]), env(&[]), &w.grant()).unwrap();
    assert_eq!(kite.argv[0], std::fs::canonicalize(w.p("opt/kite")).unwrap().display().to_string());
}

#[test]
fn launch_refuses_a_program_not_on_the_run_list() {
    let w = World::new();
    assert_eq!(check(argv(&["codex"]), env(&[]), &w.grant()), Err(Refusal::NotListed("codex".into())));
    assert_eq!(check(argv(&[]), env(&[]), &w.grant()), Err(Refusal::NoProgram));
    let by_path = w.p("bin/claude").display().to_string();
    assert_eq!(
        check(argv(&[&by_path]), env(&[]), &w.grant()),
        Err(Refusal::NotListed(by_path)),
        "a path is its own entry"
    );
    // A setting grants only the program its saved value names, and only while the run list takes a setting's.
    assert!(check(argv(&["tool"]), env(&[]), &w.grant()).is_ok());
    let mut other = w.grant();
    other.settings = vec!["kite".into()];
    assert_eq!(check(argv(&["tool"]), env(&[]), &other), Err(Refusal::NotListed("tool".into())));
    let mut no_setting = w.grant();
    no_setting.run.retain(|e| !e.starts_with("$setting:"));
    assert_eq!(check(argv(&["tool"]), env(&[]), &no_setting), Err(Refusal::NotListed("tool".into())));
}

#[test]
fn launch_refuses_a_listed_program_found_nowhere_it_may_run() {
    let w = World::new();
    assert_eq!(check(argv(&["plain"]), env(&[]), &w.grant()), Err(Refusal::NotFound("plain".into())), "not executable");
    let mut only_project = w.grant();
    only_project.login_path = vec![w.p("project/bin")];
    assert_eq!(check(argv(&["claude"]), env(&[]), &only_project), Err(Refusal::NotFound("claude".into())));
}

#[test]
fn launch_refuses_a_dangerous_flag() {
    let w = World::new();
    for flag in DANGEROUS_FLAGS {
        assert_eq!(check(argv(&["claude", "-x", flag]), env(&[]), &w.grant()), Err(Refusal::Dangerous(flag)), "{flag}");
        let with_value = format!("{flag}=true");
        assert_eq!(check(argv(&["claude", &with_value]), env(&[]), &w.grant()), Err(Refusal::Dangerous(flag)));
    }
    // Only the flag itself: a longer one, or the words inside another argument, are other arguments.
    assert!(check(argv(&["claude", "--dangerously-skip-permissions-x"]), env(&[]), &w.grant()).is_ok());
    assert!(check(argv(&["claude", "-p", "never --dangerously-skip-permissions"]), env(&[]), &w.grant()).is_ok());
}

/// The same off switches in the other spellings the CLIs accept: a hidden alias, an option whose value turns
/// approvals or the sandbox off (next to it, after `=`, or joined to a short option), and the same settings given as
/// config overrides, quoted or not, under a profile too.
#[test]
fn launch_refuses_every_spelling_of_an_off_switch() {
    let w = World::new();
    let refused = |args: &[&str]| {
        let mut all = vec!["claude"];
        all.extend_from_slice(args);
        check(argv(&all), env(&[]), &w.grant())
    };
    for args in [
        &["--yolo"][..],
        &["--allow-dangerously-skip-permissions"],
        &["--permission-mode", "bypassPermissions"],
        &["--permission-mode=bypassPermissions"],
        &["--sandbox", "danger-full-access"],
        &["--sandbox=danger-full-access"],
        &["-s", "danger-full-access"],
        &["-sdanger-full-access"],
        &["--ask-for-approval", "never"],
        &["-a", "never"],
        &["-c", "sandbox_mode=danger-full-access"],
        &["-c", "sandbox_mode=\"danger-full-access\""],
        &["--config", " sandbox_mode = 'danger-full-access' "],
        &["--config=sandbox_mode=danger-full-access"],
        &["-csandbox_mode=danger-full-access"],
        &["-c", "profiles.work.sandbox_mode=danger-full-access"],
        &["-c", "approval_policy=never"],
        &["-c", "approval_policy=\"never\""],
    ] {
        assert!(matches!(refused(args), Err(Refusal::Dangerous(_))), "{args:?}: {:?}", refused(args));
    }
    // Other values of the same options, and the words as another option's value, are fine.
    for args in [
        &["--permission-mode", "acceptEdits"][..],
        &["--sandbox", "workspace-write"],
        &["-s", "read-only"],
        &["-a", "on-request"],
        &["-c", "sandbox_mode=workspace-write"],
        &["-c", "approval_policy=untrusted"],
        &["-c", "model=never"],
        &["-p", "danger-full-access"],
    ] {
        assert!(refused(args).is_ok(), "{args:?}: {:?}", refused(args));
    }
}

#[test]
fn launch_refuses_arguments_over_their_caps() {
    let w = World::new();
    let many: Vec<String> = std::iter::once("claude".to_string()).chain((0..MAX_ARGS).map(|i| i.to_string())).collect();
    assert_eq!(check(many, env(&[]), &w.grant()), Err(Refusal::Arguments));
    let long = "x".repeat(MAX_ARGV_BYTES);
    assert_eq!(check(argv(&["claude", &long]), env(&[]), &w.grant()), Err(Refusal::Arguments));
    assert_eq!(check(argv(&["claude", "a\0b"]), env(&[]), &w.grant()), Err(Refusal::Arguments));
}

#[test]
fn launch_refuses_env_names_as_a_plugin_s_programs_are() {
    let w = World::new();
    let g = w.grant();
    for name in ["PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "AGENTLOFT_TOKEN", "AGENTLOFT_DATA_DIR"] {
        assert_eq!(
            check(argv(&["claude"]), env(&[(name, "x")]), &g),
            Err(Refusal::Env(EnvRefusal::Reserved(name.into())))
        );
    }
    assert_eq!(
        check(argv(&["claude"]), env(&[("lower", "x")]), &g),
        Err(Refusal::Env(EnvRefusal::BadName("lower".into())))
    );
    assert_eq!(
        check(argv(&["claude"]), env(&[("CODEX_HOME", "/tmp/x")]), &g),
        Err(Refusal::HomeEnv("CODEX_HOME".into())),
        "core sets the home"
    );
}

#[test]
fn launch_refuses_more_than_64_keys_or_32_kib() {
    let w = World::new();
    let g = w.grant();
    let keys: BTreeMap<String, String> = (0..=64).map(|i| (format!("K{i}"), "v".to_string())).collect();
    assert_eq!(check(argv(&["claude"]), keys, &g), Err(Refusal::Env(EnvRefusal::TooMany)));
    let at_cap: BTreeMap<String, String> = (0..64).map(|i| (format!("K{i:02}"), "v".to_string())).collect();
    assert!(check(argv(&["claude"]), at_cap, &g).is_ok(), "64 is allowed");
    // Two values under the per-variable cap, over the total.
    let big = "v".repeat(MAX_ENV_BYTES / 2);
    assert_eq!(check(argv(&["claude"]), env(&[("A", &big), ("B", &big)]), &g), Err(Refusal::EnvTooBig));
    let fits = "v".repeat(MAX_ENV_BYTES - 1);
    assert!(check(argv(&["claude"]), env(&[("A", &fits)]), &g).is_ok(), "names and values together at the cap");
}

#[test]
fn a_refusal_never_shows_a_value() {
    let w = World::new();
    let secret = "sk-secret-value";
    let refusals = [
        check(argv(&["claude"]), env(&[("PATH", secret)]), &w.grant()),
        check(argv(&["claude", secret, "\0"]), env(&[]), &w.grant()),
        check(argv(&["claude"]), env(&[("CODEX_HOME", secret)]), &w.grant()),
        check(argv(&["claude"]), env(&[("A", &format!("{secret}\0"))]), &w.grant()),
    ];
    for r in refusals {
        let shown = format!("{} {:?}", r.as_ref().unwrap_err(), r);
        assert!(!shown.contains(secret), "{shown}");
    }
}

#[test]
fn launch_refuses_a_session_id_of_another_shape() {
    use agentloft_protocol::AdapterLaunch;
    let w = World::new();
    let reply = |session: &str| AdapterLaunch {
        argv: argv(&["claude"]),
        env: None,
        session_id: Some(session.into()),
        title: Some("t".into()),
        home_files: None,
        quiet_until_prompt: None,
    };
    for bad in ["-x", "", "a b", "../up", &"a".repeat(129)] {
        assert_eq!(launch(reply(bad), &w.grant()), Err(Refusal::SessionId), "{bad:?}");
    }
    let ok = launch(reply("3f1c-9a.b_c"), &w.grant()).unwrap();
    assert_eq!(ok.session.as_ref().map(|s| s.as_str()), Some("3f1c-9a.b_c"));
    assert_eq!(ok.title.as_deref(), Some("t"));
    assert!(!ok.quiet, "an agent runs its hooks from its start unless its adapter says otherwise");
    let quiet = launch(AdapterLaunch { quiet_until_prompt: Some(true), ..reply("s") }, &w.grant()).unwrap();
    assert!(quiet.quiet);
    assert_eq!(resume_session("-rm"), Err(Refusal::SessionId), "never a flag on resume");
    assert!(resume_session("abc").is_ok());
}
