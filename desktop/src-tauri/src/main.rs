//! The macOS spike's shell: one window showing the bundled page. The page asks for its settings through
//! `config` (read from the environment once, at start) and, in test mode, writes the latency samples and the input
//! log through `write_test_file`.

#[cfg(target_os = "macos")]
mod keyboard;
#[cfg(target_os = "macos")]
mod snapshot;
#[cfg(target_os = "macos")]
mod synth;

use std::path::{Path, PathBuf};

use serde::Serialize;

#[derive(Clone, Serialize)]
struct Config {
    /// The daemon's WebSocket URL; none runs the page's local echo stub.
    url: Option<String>,
    token: Option<String>,
    project: Option<String>,
    /// A JSON argv to run instead of the login shell, e.g. `["cat"]`.
    argv: Option<Vec<String>>,
    /// `dom` forces the DOM renderer.
    renderer: Option<String>,
    /// Test mode: the folder for the samples and the input log.
    #[serde(rename = "testDir")]
    test_dir: Option<String>,
    /// Test mode only: synthetic keys to type at start, a smoke test of the latency instrumentation.
    selftest: Option<u32>,
    /// Test mode only: a key scenario to play into the window once the page is up (`synth::scenario`). The window
    /// takes focus for it: run it only when nobody is typing on the Mac.
    synth: Option<String>,
    /// Test mode only: keep the window above the others (without taking keyboard focus), so WebKit renders it
    /// while nobody looks at it; a hidden window gets no animation frames and throttled timers.
    #[serde(skip)]
    on_top: bool,
    /// Whether macOS's press-and-hold accent picker is on in this process (it should be off: held keys repeat).
    #[serde(rename = "pressAndHold")]
    press_and_hold: bool,
}

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn config_from_env() -> Result<Config, String> {
    let argv = match env("AGENTLOFT_ARGV") {
        Some(json) => Some(
            serde_json::from_str::<Vec<String>>(&json)
                .map_err(|e| format!("AGENTLOFT_ARGV must be a JSON array of strings: {e}"))?,
        ),
        None => None,
    };
    let test_dir = env("AGENTLOFT_DESKTOP_TEST_DIR");
    if let Some(dir) = &test_dir {
        std::fs::create_dir_all(dir).map_err(|e| format!("AGENTLOFT_DESKTOP_TEST_DIR {dir}: {e}"))?;
    }
    let selftest = match env("AGENTLOFT_DESKTOP_SELFTEST") {
        Some(n) => Some(n.parse::<u32>().map_err(|e| format!("AGENTLOFT_DESKTOP_SELFTEST must be a key count: {e}"))?),
        None => None,
    };
    let on_top = env("AGENTLOFT_DESKTOP_ON_TOP").is_some_and(|v| v == "1");
    let synth = env("AGENTLOFT_DESKTOP_SYNTH");
    if (selftest.is_some() || on_top || synth.is_some()) && test_dir.is_none() {
        return Err("AGENTLOFT_DESKTOP_SELFTEST, _ON_TOP and _SYNTH need AGENTLOFT_DESKTOP_TEST_DIR".into());
    }
    Ok(Config {
        url: env("AGENTLOFT_URL"),
        token: env("AGENTLOFT_TOKEN"),
        project: env("AGENTLOFT_PROJECT"),
        argv,
        renderer: env("AGENTLOFT_RENDERER"),
        test_dir,
        selftest,
        synth,
        on_top,
        press_and_hold: press_and_hold_enabled(),
    })
}

#[tauri::command]
fn get_config(state: tauri::State<'_, Config>) -> Config {
    state.inner().clone()
}

/// The page may write only these files, and only into the test folder.
const TEST_FILES: [&str; 4] = ["samples.json", "input-log.json", "page-state.json", "events.json"];

#[tauri::command]
fn write_test_file(state: tauri::State<'_, Config>, name: String, json: String) -> Result<(), String> {
    let dir = state.test_dir.as_ref().ok_or("not in test mode")?;
    if !TEST_FILES.contains(&name.as_str()) {
        return Err(format!("{name} is not a test file"));
    }
    let path = PathBuf::from(dir).join(&name);
    let tmp = path.with_extension("json.tmp");
    write_file(&tmp, json.as_bytes())?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("{}: {e}", path.display()))
}

/// Writes a file in the test folder, refusing a symlink in its place: the page names the file, and a link planted
/// there must not turn the write into one somewhere else.
fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(format!("{} is a symlink; not writing through it", path.display()));
    }
    std::fs::write(path, bytes).map_err(|e| format!("{}: {e}", path.display()))
}

/// Test mode: writes a PNG of the page as WebKit composited it to `<test dir>/<name>.png` and returns its path.
#[cfg(target_os = "macos")]
#[tauri::command]
async fn snapshot(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Config>,
    name: String,
) -> Result<String, String> {
    let dir = state.test_dir.clone().ok_or("not in test mode")?;
    if name.is_empty() || name.len() > 64 || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(format!("{name:?} is not a snapshot name (letters, digits and -)"));
    }
    let png = snapshot::png(&window).await?;
    let path = PathBuf::from(dir).join(format!("{name}.png"));
    write_file(&path, &png)?;
    Ok(path.display().to_string())
}

#[cfg(target_os = "macos")]
fn press_and_hold_enabled() -> bool {
    keyboard::press_and_hold_enabled()
}

#[cfg(not(target_os = "macos"))]
fn press_and_hold_enabled() -> bool {
    false
}

/// Test mode: plays one of `synth`'s key scenarios into this app's own window.
#[cfg(target_os = "macos")]
#[tauri::command]
async fn synth_keys(
    window: tauri::WebviewWindow,
    state: tauri::State<'_, Config>,
    scenario: String,
) -> Result<(), String> {
    state.test_dir.as_ref().ok_or("not in test mode")?;
    let keys = synth::scenario(&scenario).ok_or_else(|| format!("{scenario:?} is not a key scenario"))?;
    // AppKit's text input runs only in the key window of the active app: the window comes forward and takes focus.
    window.set_focus().map_err(|e| e.to_string())?;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    synth::play(window, keys).await
}

fn main() {
    // Before any window: a held key repeats, as in Terminal.app, instead of opening the accent picker.
    #[cfg(target_os = "macos")]
    keyboard::opt_out_of_press_and_hold();
    let config = config_from_env().unwrap_or_else(|e| {
        eprintln!("agentloft-desktop: {e}");
        std::process::exit(2);
    });
    let on_top = config.on_top;
    tauri::Builder::default()
        .setup(move |app| {
            if on_top && let Some(window) = tauri::Manager::get_webview_window(app, "main") {
                window.set_always_on_top(true)?;
            }
            Ok(())
        })
        .manage(config)
        .invoke_handler(tauri::generate_handler![get_config, write_test_file, snapshot, synth_keys])
        .run(tauri::generate_context!())
        .expect("the window runs");
}

#[cfg(test)]
mod tests {
    use super::write_file;

    #[test]
    fn a_symlink_in_the_test_folder_is_not_written_through() {
        let dir = std::env::temp_dir().join(format!("agentloft-desktop-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let elsewhere = dir.join("elsewhere.txt");
        std::fs::write(&elsewhere, "keep").unwrap();
        let link = dir.join("samples.json");
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&elsewhere, &link).unwrap();
        assert!(write_file(&link, b"{}").is_err());
        assert_eq!(std::fs::read_to_string(&elsewhere).unwrap(), "keep");
        let plain = dir.join("input-log.json");
        write_file(&plain, b"[]").unwrap();
        assert_eq!(std::fs::read_to_string(&plain).unwrap(), "[]");
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
