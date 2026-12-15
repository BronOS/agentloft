//! The macOS spike's shell: one window showing the bundled page. The page asks for its settings through
//! `config` (read from the environment once, at start) and, in test mode, writes the latency samples and the input
//! log through `write_test_file`.

#[cfg(target_os = "macos")]
mod snapshot;

use std::path::PathBuf;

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
    /// Test mode only: keep the window above the others (without taking keyboard focus), so WebKit renders it
    /// while nobody looks at it; a hidden window gets no animation frames and throttled timers.
    #[serde(skip)]
    on_top: bool,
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
    if (selftest.is_some() || on_top) && test_dir.is_none() {
        return Err("AGENTLOFT_DESKTOP_SELFTEST and AGENTLOFT_DESKTOP_ON_TOP need AGENTLOFT_DESKTOP_TEST_DIR".into());
    }
    Ok(Config {
        url: env("AGENTLOFT_URL"),
        token: env("AGENTLOFT_TOKEN"),
        project: env("AGENTLOFT_PROJECT"),
        argv,
        renderer: env("AGENTLOFT_RENDERER"),
        test_dir,
        selftest,
        on_top,
    })
}

#[tauri::command]
fn get_config(state: tauri::State<'_, Config>) -> Config {
    state.inner().clone()
}

/// The page may write only these files, and only into the test folder.
const TEST_FILES: [&str; 3] = ["samples.json", "input-log.json", "page-state.json"];

#[tauri::command]
fn write_test_file(state: tauri::State<'_, Config>, name: String, json: String) -> Result<(), String> {
    let dir = state.test_dir.as_ref().ok_or("not in test mode")?;
    if !TEST_FILES.contains(&name.as_str()) {
        return Err(format!("{name} is not a test file"));
    }
    let path = PathBuf::from(dir).join(&name);
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)
        .and_then(|()| std::fs::rename(&tmp, &path))
        .map_err(|e| format!("{}: {e}", path.display()))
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
    std::fs::write(&path, png).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(path.display().to_string())
}

fn main() {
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
        .invoke_handler(tauri::generate_handler![get_config, write_test_file, snapshot])
        .run(tauri::generate_context!())
        .expect("the window runs");
}
