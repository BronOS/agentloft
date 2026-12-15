//! Types real OS key events into the desktop spike's window: keyboard events made by Core Graphics, delivered to
//! the target app's process the way the window server delivers a key, so WebKit's whole native input path runs.
//! A synthetic DOM event inside the page skips that path and measures less.
//!
//! Safety: keys go only to the target process (`post_to_pid`), and only while it is the frontmost app; if anything
//! else comes forward the run stops, so a run can never type into another window.
//!
//! Usage (launched with `open`, see desktop/README.md):
//!   agentloft-key-driver --out DIR [--pid N | --app NAME] latency [--count 500] [--rate 15]
//!   agentloft-key-driver --out DIR [--pid N | --app NAME] keys [--paste]
//! `latency` types a..z cycling, Enter every 64th key. `keys` sends the shortcut checks (Cmd and Ctrl keys); the
//! page's input log then shows what reached the terminal. With `--paste` the clipboard is set to a marker for the
//! Cmd+V check and the person's text is put back afterwards. Writes `DIR/driver-log.json`.

use std::ffi::c_void;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use core_foundation::base::TCFType;
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::CFDictionary;
use core_foundation::runloop::{CFRunLoop, kCFRunLoopDefaultMode};
use core_foundation::string::{CFString, CFStringRef};
use core_graphics::event::{CGEvent, CGEventFlags, CGKeyCode};
use core_graphics::event_source::{CGEventSource, CGEventSourceStateID};
use objc2_app_kit::{
    NSApplicationActivationOptions, NSPasteboard, NSPasteboardTypeString, NSRunningApplication, NSWorkspace,
};
use objc2_foundation::NSString;
use serde_json::{Value, json};

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
    static kAXTrustedCheckOptionPrompt: CFStringRef;
}

const RETURN: CGKeyCode = 36;
/// US ANSI key codes for a..z. Only the physical key is chosen: the character comes from the person's input
/// source, and the page measures whatever character xterm.js produced.
const LETTERS: [CGKeyCode; 26] =
    [0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7, 16, 6];
const KEY_C: CGKeyCode = 8;
const KEY_V: CGKeyCode = 9;
const KEY_K: CGKeyCode = 40;
const KEY_X: CGKeyCode = 7;
const KEY_Z: CGKeyCode = 6;
const KEY_D: CGKeyCode = 2;
const KEY_EQUAL: CGKeyCode = 24;
const KEY_MINUS: CGKeyCode = 27;
const KEY_0: CGKeyCode = 29;
/// How long the driver waits for the target window to be frontmost before it gives up without typing.
const FRONT_WAIT: Duration = Duration::from_secs(10);
/// What `--paste` puts on the clipboard; the shortcut check looks for it in the input log.
const PASTE_MARKER: &str = "agentloft-paste-check";

struct Args {
    out: String,
    pid: Option<i32>,
    app: String,
    mode: String,
    count: u32,
    rate: f64,
    paste: bool,
}

fn parse_args() -> Result<Args, String> {
    let mut a = Args {
        out: String::new(),
        pid: None,
        app: "agentloft-desktop".into(),
        mode: String::new(),
        count: 500,
        rate: 15.0,
        paste: false,
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut value = |name: &str| it.next().ok_or(format!("{name} needs a value"));
        match arg.as_str() {
            "--out" => a.out = value("--out")?,
            "--pid" => a.pid = Some(value("--pid")?.parse().map_err(|e| format!("--pid: {e}"))?),
            "--app" => a.app = value("--app")?,
            "--count" => a.count = value("--count")?.parse().map_err(|e| format!("--count: {e}"))?,
            "--rate" => a.rate = value("--rate")?.parse().map_err(|e| format!("--rate: {e}"))?,
            "--paste" => a.paste = true,
            "latency" | "keys" => a.mode = arg,
            other => return Err(format!("unknown argument {other}")),
        }
    }
    if a.out.is_empty() {
        return Err(
            "--out DIR is required (the driver is launched with open, so it has no terminal to print to)".into()
        );
    }
    if a.mode.is_empty() {
        return Err("say `latency` or `keys`".into());
    }
    if !(a.rate > 0.0 && a.rate <= 60.0) || a.count == 0 || a.count > 10_000 {
        return Err("--rate must be in (0, 60] and --count in 1..=10000".into());
    }
    Ok(a)
}

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// Waits while letting the run loop deliver notifications, so the frontmost-app state stays current.
fn pause(d: Duration) {
    let until = Instant::now() + d;
    while let Some(left) = until.checked_duration_since(Instant::now()) {
        if left.is_zero() {
            break;
        }
        // SAFETY: the default mode constant is a static CFString provided by CoreFoundation.
        CFRunLoop::run_in_mode(unsafe { kCFRunLoopDefaultMode }, left.min(Duration::from_millis(5)), false);
    }
}

fn trusted() -> bool {
    // SAFETY: both values are valid CoreFoundation objects for the call's duration.
    unsafe {
        let key = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
        let options = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), CFBoolean::true_value().as_CFType())]);
        AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef() as *const c_void)
    }
}

fn find_target(args: &Args) -> Result<objc2::rc::Retained<NSRunningApplication>, String> {
    if let Some(pid) = args.pid {
        return NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
            .ok_or(format!("no app with pid {pid}"));
    }
    let apps = NSWorkspace::sharedWorkspace().runningApplications();
    let matches: Vec<_> =
        apps.iter().filter(|app| app.localizedName().is_some_and(|n| n.to_string() == args.app)).collect();
    match matches.as_slice() {
        [one] => Ok(one.clone()),
        [] => Err(format!("{} is not running", args.app)),
        _ => Err(format!("{} instances of {} are running; pass --pid", matches.len(), args.app)),
    }
}

fn frontmost_pid() -> Option<i32> {
    NSWorkspace::sharedWorkspace().frontmostApplication().map(|a| a.processIdentifier())
}

struct Keyboard {
    source: CGEventSource,
    pid: i32,
    log: Vec<Value>,
}

impl Keyboard {
    /// One key press (down, then up) with modifiers, only while the target is frontmost.
    fn press(&mut self, label: &str, code: CGKeyCode, flags: CGEventFlags) -> Result<(), String> {
        if frontmost_pid() != Some(self.pid) {
            return Err(format!("the target window lost the front before {label:?}: stopped, nothing more was typed"));
        }
        for down in [true, false] {
            let event = CGEvent::new_keyboard_event(self.source.clone(), code, down)
                .map_err(|()| "cannot create a keyboard event".to_string())?;
            event.set_flags(flags);
            event.post_to_pid(self.pid);
        }
        self.log.push(json!({ "t": now_ms(), "key": label }));
        Ok(())
    }
}

fn run(args: &Args) -> Result<Value, String> {
    if !trusted() {
        return Err("Accessibility is not granted to this app: System Settings > Privacy & Security > Accessibility, \
                    turn on agentloft-key-driver, then run it again"
            .into());
    }
    let target = find_target(args)?;
    let pid = target.processIdentifier();
    #[allow(deprecated)] // the only option that brings a window forward from a background helper on every macOS
    target.activateWithOptions(NSApplicationActivationOptions::ActivateIgnoringOtherApps);
    // macOS may refuse to let a background helper activate another app; then the person clicks the window.
    let deadline = Instant::now() + FRONT_WAIT;
    while frontmost_pid() != Some(pid) {
        if Instant::now() > deadline {
            return Err(format!(
                "the target window did not come to the front within {}s: click it sooner",
                FRONT_WAIT.as_secs()
            ));
        }
        pause(Duration::from_millis(50));
    }
    pause(Duration::from_millis(500)); // let the window settle as key window before the first key
    let source = CGEventSource::new(CGEventSourceStateID::HIDSystemState)
        .map_err(|()| "cannot create an event source".to_string())?;
    let mut kb = Keyboard { source, pid, log: Vec::new() };
    let started = now_ms();

    match args.mode.as_str() {
        "latency" => {
            let interval = Duration::from_secs_f64(1.0 / args.rate);
            let mut next = Instant::now();
            for i in 0..args.count {
                // A newline every 64 keys: macOS cooked mode holds at most 1,024 bytes per line.
                let (label, code) = if (i + 1) % 64 == 0 {
                    ("Enter".to_string(), RETURN)
                } else {
                    let n = (i as usize) % 26;
                    (((b'a' + n as u8) as char).to_string(), LETTERS[n])
                };
                kb.press(&label, code, CGEventFlags::CGEventFlagNull)?;
                next += interval;
                pause(next.saturating_duration_since(Instant::now()));
            }
        }
        "keys" => {
            let saved = if args.paste { Some(set_clipboard(PASTE_MARKER)?) } else { None };
            let result = shortcuts(&mut kb, args.paste);
            if let Some(saved) = saved {
                restore_clipboard(saved);
            }
            result?;
        }
        _ => unreachable!("checked in parse_args"),
    }
    Ok(json!({
        "mode": args.mode, "pid": pid, "rate": args.rate, "startedAt": started, "endedAt": now_ms(),
        "pasteMarker": if args.paste { Some(PASTE_MARKER) } else { None }, "sent": kb.log,
    }))
}

/// The shortcut checks, in an order that keeps a shell alive until the end: a plain `x` first marks where the
/// checks start in the input log; Ctrl+D last, since it ends a shell at an empty prompt.
fn shortcuts(kb: &mut Keyboard, paste: bool) -> Result<(), String> {
    let cmd = CGEventFlags::CGEventFlagCommand;
    let ctrl = CGEventFlags::CGEventFlagControl;
    let gap = || pause(Duration::from_millis(400));
    kb.press("x", KEY_X, CGEventFlags::CGEventFlagNull)?;
    gap();
    let mut steps: Vec<(&str, CGKeyCode, CGEventFlags)> = vec![
        ("Cmd+C", KEY_C, cmd),
        ("Cmd+K", KEY_K, cmd),
        ("Cmd+=", KEY_EQUAL, cmd),
        ("Cmd+-", KEY_MINUS, cmd),
        ("Cmd+0", KEY_0, cmd),
    ];
    if paste {
        steps.push(("Cmd+V", KEY_V, cmd));
    }
    steps.extend([("Ctrl+C", KEY_C, ctrl), ("Ctrl+Z", KEY_Z, ctrl), ("Ctrl+D", KEY_D, ctrl)]);
    for (label, code, flags) in steps {
        kb.press(label, code, flags)?;
        gap();
    }
    Ok(())
}

/// Puts `text` on the clipboard and returns what was there. Refuses unless the clipboard is empty or holds plain text
/// alone: anything richer (a copy from a browser carries HTML and rich text beside the text) could not be put back.
fn set_clipboard(text: &str) -> Result<Option<String>, String> {
    let board = NSPasteboard::generalPasteboard();
    // SAFETY: NSPasteboardTypeString is a static NSString provided by AppKit.
    let kind = unsafe { NSPasteboardTypeString };
    let items = board.pasteboardItems().map(|i| i.count()).unwrap_or(0);
    let types: Vec<String> = board.types().map(|t| t.iter().map(|t| t.to_string()).collect()).unwrap_or_default();
    if !plain_text_only(items, &types) {
        return Err(format!(
            "the clipboard holds more than plain text ({}); copy some plain text or clear it, or run without --paste",
            types.join(", ")
        ));
    }
    let saved = board.stringForType(kind).map(|s| s.to_string());
    board.clearContents();
    board.setString_forType(&NSString::from_str(text), kind);
    Ok(saved)
}

/// Pasteboard types that are the plain text itself (its modern name, its legacy alias and its UTF-16 forms).
const PLAIN_TEXT: [&str; 4] =
    ["public.utf8-plain-text", "NSStringPboardType", "public.utf16-plain-text", "public.utf16-external-plain-text"];

/// Whether the clipboard can be saved and put back as a string: empty, or one item whose types are all plain text.
fn plain_text_only(items: usize, types: &[String]) -> bool {
    items == 0 || (items == 1 && !types.is_empty() && types.iter().all(|t| PLAIN_TEXT.contains(&t.as_str())))
}

fn restore_clipboard(saved: Option<String>) {
    let board = NSPasteboard::generalPasteboard();
    board.clearContents();
    if let Some(text) = saved {
        // SAFETY: as in set_clipboard.
        board.setString_forType(&NSString::from_str(&text), unsafe { NSPasteboardTypeString });
    }
}

fn main() {
    let result = parse_args().map(|args| {
        let report = run(&args).unwrap_or_else(|e| json!({ "error": e }));
        (args.out, report)
    });
    match result {
        Ok((out, report)) => {
            let path = std::path::Path::new(&out).join("driver-log.json");
            let failed = report.get("error").is_some();
            if let Err(e) = std::fs::create_dir_all(&out).and_then(|()| std::fs::write(&path, report.to_string())) {
                eprintln!("agentloft-key-driver: {}: {e}", path.display());
                std::process::exit(1);
            }
            std::process::exit(if failed { 1 } else { 0 });
        }
        Err(e) => {
            eprintln!("agentloft-key-driver: {e}");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::plain_text_only;

    fn types(t: &[&str]) -> Vec<String> {
        t.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn plain_text_alone_or_nothing_can_be_put_back() {
        assert!(plain_text_only(0, &[]));
        assert!(plain_text_only(1, &types(&["public.utf8-plain-text"])));
        assert!(plain_text_only(1, &types(&["public.utf8-plain-text", "NSStringPboardType"])));
    }

    #[test]
    fn anything_richer_is_refused() {
        // A copy from a browser: the text plus HTML and rich text, which a string restore would lose.
        assert!(!plain_text_only(1, &types(&["public.html", "public.rtf", "public.utf8-plain-text"])));
        assert!(!plain_text_only(1, &types(&["public.png"])));
        assert!(!plain_text_only(2, &types(&["public.utf8-plain-text"])));
        assert!(!plain_text_only(1, &[]));
    }
}
