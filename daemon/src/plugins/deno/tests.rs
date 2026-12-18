use std::path::PathBuf;

use proptest::prelude::*;

use super::*;

fn dirs() -> Dirs {
    Dirs {
        package: PathBuf::from("/d/plugins/packages/dev.example.notes/1.2.0-abc"),
        main: PathBuf::from("/d/plugins/packages/dev.example.notes/1.2.0-abc/backend/main.js"),
        runtime: PathBuf::from("/d/plugins/runtime/0f1e2d"),
        data: vec![
            PathBuf::from("/d/plugins/data/dev.example.notes/app"),
            PathBuf::from("/d/plugins/data/dev.example.notes/projects/7"),
        ],
        home: PathBuf::from("/d/plugins/data/dev.example.notes/app/.home"),
        host_dir: PathBuf::from("/d/plugins/runtime/hosts/dev.example.notes-7"),
    }
}

const KNOBS: Knobs = Knobs { heap_mb: HEAP_MB, daemon_port: 7433 };

fn strings(args: &[OsString]) -> Vec<String> {
    args.iter().map(|a| a.to_str().expect("utf-8").to_string()).collect()
}

fn hosts(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

#[test]
fn flags_snapshot_per_manifest() {
    let deny = "--deny-net=127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,100.64.0.0/10,0.0.0.0/8,\
                localhost,[::1],[::ffff:127.0.0.1],[::],[::ffff:0.0.0.0],127.0.0.1:7433,[::1]:7433";
    let head = [
        "run",
        "--no-prompt",
        "--no-remote",
        "--no-npm",
        "--no-config",
        "--cached-only",
        "--no-lock",
        "--import-map=/d/plugins/runtime/hosts/dev.example.notes-7/import-map.json",
        "--v8-flags=--max-old-space-size=256",
        "--allow-read=/d/plugins/packages/dev.example.notes/1.2.0-abc,/d/plugins/runtime/0f1e2d,\
         /d/plugins/data/dev.example.notes/app,/d/plugins/data/dev.example.notes/projects/7",
        "--allow-write=/d/plugins/data/dev.example.notes/app,/d/plugins/data/dev.example.notes/projects/7",
    ];
    let tail = [
        deny,
        "/d/plugins/runtime/0f1e2d/deno-host/src/main.ts",
        "file:///d/plugins/packages/dev.example.notes/1.2.0-abc/backend/main.js",
    ];

    // A manifest with net hosts (one given twice, one in capitals, one with a port): sorted, lower-cased, once each.
    let with_net = flags(&hosts(&["example.com:8443", "API.github.com", "api.github.com"]), &dirs(), KNOBS).unwrap();
    let mut expected: Vec<&str> = head.to_vec();
    expected.push("--allow-net=api.github.com,example.com:8443");
    expected.extend(tail);
    assert_eq!(strings(&with_net), expected);

    // A manifest with no net: no --allow-net at all, the deny list still there.
    let without = flags(&[], &dirs(), KNOBS).unwrap();
    let mut expected: Vec<&str> = head.to_vec();
    expected.extend(tail);
    assert_eq!(strings(&without), expected);

    // No data folder: no --allow-write.
    let mut d = dirs();
    d.data.clear();
    assert!(!strings(&flags(&[], &d, KNOBS).unwrap()).iter().any(|a| a.starts_with("--allow-write")));
}

#[test]
fn a_host_that_is_not_a_name_is_refused() {
    for bad in [
        "",
        "localhost",
        "127.0.0.1",
        "10.1.2.3:80",
        "[::1]",
        "::1",
        "*.example.com",
        "example.com:0",
        "example.com:65536",
        "example.com:",
        "example.com:080",
        "-bad.example.com",
        "bad-.example.com",
        "a..b",
        ".example.com",
        "example.com.",
        "exa mple.com",
        "exämple.com",
        "example.com/path",
        "user@example.com",
        "example.com,evil.com",
        "2130706433",
        "0x7f.0.0.1",
        "example.123",
    ] {
        assert!(matches!(flags(&hosts(&[bad]), &dirs(), KNOBS), Err(Refusal::BadHost(_))), "{bad:?} should be refused");
    }
    let long = format!("{}.com", "a".repeat(64));
    assert!(flags(&[long], &dirs(), KNOBS).is_err(), "a label above 63");
    for good in ["example.com", "a-b.example.co.uk", "x1.io:443", "1password.com"] {
        assert!(flags(&hosts(&[good]), &dirs(), KNOBS).is_ok(), "{good:?} should pass");
    }
}

#[test]
fn a_folder_deno_cannot_carry_is_refused() {
    for bad in ["relative/data", "/d/with,comma", "/d/with\nnewline"] {
        let mut d = dirs();
        d.data = vec![PathBuf::from(bad)];
        assert!(matches!(flags(&[], &d, KNOBS), Err(Refusal::BadPath(_))), "{bad:?}");
    }
    let mut d = dirs();
    d.package = PathBuf::from("/p,q");
    assert!(flags(&[], &d, KNOBS).is_err());
}

#[test]
fn deno_starts_with_only_its_own_variables() {
    let names =
        |env: Vec<(OsString, OsString)>| env.into_iter().map(|(k, _)| k.into_string().unwrap()).collect::<Vec<_>>();
    assert_eq!(
        names(env(&dirs(), None)),
        ["HOME", "DENO_DIR", "DENO_NO_UPDATE_CHECK", "DENO_NO_PACKAGE_JSON", "NO_COLOR"]
    );
    assert_eq!(names(env(&dirs(), Some("Europe/Lisbon"))).last().unwrap(), "TZ");
    assert_eq!(names(env(&dirs(), Some(""))).len(), 5, "an empty TZ is left out");
    let all = env(&dirs(), None);
    assert_eq!(all[1].1, PathBuf::from("/d/plugins/runtime/hosts/dev.example.notes-7/deno").into_os_string());
}

#[test]
fn the_import_map_blocks_every_file_but_the_package_and_the_library() {
    let map: serde_json::Value = serde_json::from_str(&import_map(&dirs()).unwrap()).unwrap();
    let imports = map["imports"].as_object().unwrap();
    assert_eq!(imports.len(), 4);
    assert_eq!(imports["file:///"], BLOCKED);
    let package = "file:///d/plugins/packages/dev.example.notes/1.2.0-abc/";
    assert_eq!(imports[package], package);
    assert_eq!(imports["file:///d/plugins/runtime/0f1e2d/"], "file:///d/plugins/runtime/0f1e2d/");
    assert_eq!(imports[API_SPECIFIER], "file:///d/plugins/runtime/0f1e2d/sdk/src/plugin/index.ts");
}

#[test]
fn file_urls_are_encoded_as_deno_encodes_them() {
    let p = PathBuf::from("/d/a b/100%/q?#/é/{x}");
    assert_eq!(file_url(&p).unwrap(), "file:///d/a%20b/100%25/q%3F%23/%C3%A9/%7Bx%7D");
}

/// Hosts as a manifest might hold them: valid names, names with ports, and junk.
fn any_host() -> impl Strategy<Value = String> {
    prop_oneof![
        "[a-z][a-z0-9-]{0,10}\\.[a-z]{2,6}(:[1-9][0-9]{0,3})?",
        "[A-Za-z0-9.:*/\\[\\]@ ,-]{0,24}",
        Just("127.0.0.1".to_string()),
        Just("[::1]".to_string()),
        Just("localhost".to_string()),
    ]
}

fn any_dirs() -> impl Strategy<Value = Dirs> {
    prop::collection::vec("/[a-z]{1,6}(/[a-z ,%]{1,6}){0,3}", 0..4).prop_map(|data| {
        let mut d = dirs();
        d.data = data.into_iter().map(PathBuf::from).collect();
        d
    })
}

proptest! {
    #[test]
    fn no_forbidden_flag_for_any_grants(list in prop::collection::vec(any_host(), 0..6), d in any_dirs(), port in 1u16..) {
        let knobs = Knobs { heap_mb: HEAP_MB, daemon_port: port };
        let Ok(args) = flags(&list, &d, knobs) else { return Ok(()) };
        let args = strings(&args);
        for a in &args {
            for never in NEVER {
                prop_assert!(a != never && !a.starts_with(&format!("{never}=")), "forbidden {a}");
            }
            prop_assert!(!a.starts_with("--unstable") && !a.starts_with("--inspect"), "forbidden {a}");
            prop_assert!(a != "--allow-net" && a != "--allow-read" && a != "--allow-write", "an unscoped grant: {a}");
        }
        // Reads: the package, the library and the data folders, nothing else; writes: the data folders only. No
        // project and no other folder.
        let data: Vec<String> = d.data.iter().map(|p| p.to_str().unwrap().to_string()).collect();
        let mut readable = vec![d.package.to_str().unwrap().to_string(), d.runtime.to_str().unwrap().to_string()];
        readable.extend(data.clone());
        for a in &args {
            if let Some(v) = a.strip_prefix("--allow-read=") {
                prop_assert_eq!(v.split(',').map(str::to_string).collect::<Vec<_>>(), readable.clone());
            }
            if let Some(v) = a.strip_prefix("--allow-write=") {
                prop_assert_eq!(v.split(',').map(str::to_string).collect::<Vec<_>>(), data.clone());
            }
        }
        let net = args.iter().filter(|a| a.starts_with("--allow-net=")).count();
        prop_assert!(net <= 1);
    }

    #[test]
    fn the_deny_list_is_never_shorter(list in prop::collection::vec(any_host(), 0..6), port in 1u16..) {
        let knobs = Knobs { heap_mb: HEAP_MB, daemon_port: port };
        let Ok(args) = flags(&list, &dirs(), knobs) else { return Ok(()) };
        let args = strings(&args);
        let denies: Vec<&String> = args.iter().filter(|a| a.starts_with("--deny-net=")).collect();
        prop_assert_eq!(denies.len(), 1);
        let listed: Vec<&str> = denies[0].trim_start_matches("--deny-net=").split(',').collect();
        let whole = deny_net(port);
        prop_assert_eq!(listed.clone(), whole.iter().map(String::as_str).collect::<Vec<_>>());
        for d in DENY_NET {
            prop_assert!(listed.contains(d));
        }
        let v4 = format!("127.0.0.1:{port}");
        let v6 = format!("[::1]:{port}");
        prop_assert!(listed.contains(&v4.as_str()));
        prop_assert!(listed.contains(&v6.as_str()));
        // The deny list is never in the allow list, and nothing allowed is an address.
        if let Some(allow) = args.iter().find_map(|a| a.strip_prefix("--allow-net=")) {
            for h in allow.split(',') {
                let name = h.rsplit_once(':').map_or(h, |(n, _)| n);
                prop_assert!(!name.starts_with('[') && !name.bytes().all(|b| b.is_ascii_digit() || b == b'.'), "{h}");
            }
        }
    }
}

/// The pinned Deno that `scripts/fetch-deno` put in place. A test that needs it fails, with the command, when it is
/// missing: it never skips.
pub(crate) fn pinned_deno() -> PathBuf {
    let target = std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../target"));
    let deno = target.join("runtime/deno");
    assert!(deno.exists(), "no Deno at {}: run scripts/fetch-deno", deno.display());
    deno
}

/// The import map against the real Deno: a package in a folder whose name needs encoding still imports its own
/// modules and the API module, and an import of a file outside it is blocked.
#[test]
fn the_import_map_fences_imports_in_real_deno() {
    let root = tempfile::tempdir().unwrap();
    let base = root.path().join("odd name 100% é#");
    let d = Dirs {
        package: base.join("pkg"),
        main: base.join("pkg/main.ts"),
        runtime: base.join("rt"),
        data: vec![base.join("data")],
        home: base.join("data/.home"),
        host_dir: base.join("host"),
    };
    for dir in [&d.package, &d.runtime.join("deno-host/src/ctx"), &d.data[0], &d.host_dir, &base.join("outside")] {
        std::fs::create_dir_all(dir).unwrap();
    }
    std::fs::write(d.package.join("lib.ts"), "export const lib = 'LIB';").unwrap();
    std::fs::create_dir_all(d.api().parent().unwrap()).unwrap();
    std::fs::write(d.api(), "export const api = 'API';").unwrap();
    std::fs::write(base.join("outside/secret.txt"), "OUTSIDE").unwrap();
    std::fs::write(
        &d.main,
        "import { lib } from './lib.ts'; import { api } from 'agentloft:plugin';\n\
         let outside = 'blocked';\n\
         try { outside = (await import('../outside/secret.txt', { with: { type: 'text' } })).default; } catch {}\n\
         console.error(JSON.stringify({ lib, api, outside }));",
    )
    .unwrap();
    // The entry point the flags name: here it only imports the plugin's main, as the host library will.
    std::fs::write(d.entry(), "await import(Deno.args[0]);").unwrap();
    std::fs::write(d.import_map(), import_map(&d).unwrap()).unwrap();

    let args = flags(&[], &d, KNOBS).unwrap();
    let out = std::process::Command::new(pinned_deno())
        .env_clear()
        .envs(env(&d, None))
        .args(&args)
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success(), "deno failed: {stderr}");
    assert!(stderr.contains(r#"{"lib":"LIB","api":"API","outside":"blocked"}"#), "{stderr}");
}

/// The unspecified address reaches this machine (on Linux a connect to `::` lands on `::1`, where the daemon listens):
/// the deny list refuses it, and its mapped form, even for a name the owner allowed that resolves to it. Against the
/// real Deno, with `[::]` allowed outright and a listener on `[::1]`.
#[test]
fn the_unspecified_address_is_denied_in_real_deno() {
    let Ok(listener) = std::net::TcpListener::bind("[::1]:0") else { panic!("no IPv6 loopback here") };
    let port = listener.local_addr().unwrap().port();
    let dir = tempfile::tempdir().unwrap();
    let script = dir.path().join("probe.ts");
    std::fs::write(
        &script,
        format!(
            "for (const hostname of ['::', '::ffff:0.0.0.0']) {{\n\
               try {{ (await Deno.connect({{ hostname, port: {port} }})).close(); console.error(hostname + ' REACHED'); }}\n\
               catch (e) {{ console.error(hostname + ' ' + e.name); }}\n\
             }}"
        ),
    )
    .unwrap();
    let out = std::process::Command::new(pinned_deno())
        .env_clear()
        .env("DENO_DIR", dir.path().join("deno"))
        .args(["run", "--no-prompt", "--no-config", "--no-remote", "--no-npm"])
        .arg(format!("--allow-net=[::]:{port},[::ffff:0.0.0.0]:{port}"))
        .arg(format!("--deny-net={}", deny_net(KNOBS.daemon_port).join(",")))
        .arg(&script)
        .stdin(std::process::Stdio::null())
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(!stderr.contains("REACHED"), "{stderr}");
    assert!(stderr.contains(":: NotCapable") && stderr.contains("::ffff:0.0.0.0 NotCapable"), "{stderr}");
    drop(listener);
}

/// fetchPublic's caps are the same on both sides: 16 MiB (the host library refuses a larger maxBytes before it asks)
/// and 30 s.
#[test]
fn fetch_publics_caps_are_16_mib_and_30_seconds_on_both_sides() {
    use crate::plugins::fetch::{FETCH_DEADLINE, FETCH_MAX};
    assert_eq!(FETCH_MAX, 16 * 1024 * 1024);
    assert_eq!(FETCH_DEADLINE, std::time::Duration::from_secs(30));
    let net = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../deno-host/src/ctx/net.ts");
    let net = std::fs::read_to_string(net).unwrap();
    assert!(net.contains("export const MAX_FETCH = 16 * 1024 * 1024;"), "the host library's cap moved");
}
