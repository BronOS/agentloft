//! Test mode only: key events made inside the app and sent to its own window, so AppKit's text input (dead keys,
//! press-and-hold) and WebKit run as for a typed key. Nothing leaves the process: no Accessibility grant is needed,
//! and no other app can receive them. What reaches the page is read from its event trace and input log.

use std::time::Duration;

use objc2::MainThreadMarker;
use objc2_app_kit::{NSEvent, NSEventModifierFlags, NSEventType, NSView, NSWindow};
use objc2_foundation::{NSPoint, NSProcessInfo, NSString};

/// One key event: macOS virtual key code, the characters AppKit would report, Option held, a repeat, or a release.
#[derive(Clone, Copy)]
pub struct Key {
    code: u16,
    chars: &'static str,
    plain: &'static str,
    option: bool,
    repeat: bool,
    up: bool,
}

const fn down(code: u16, chars: &'static str) -> Key {
    Key { code, chars, plain: chars, option: false, repeat: false, up: false }
}

const fn up(code: u16, chars: &'static str) -> Key {
    Key { up: true, ..down(code, chars) }
}

/// Option+key: a dead key on the US layout reports no characters.
const fn option_down(code: u16, plain: &'static str) -> Key {
    Key { code, chars: "", plain, option: true, repeat: false, up: false }
}

const fn option_up(code: u16, plain: &'static str) -> Key {
    Key { up: true, ..option_down(code, plain) }
}

const E: u16 = 14;
const X: u16 = 7;
const J: u16 = 38;

/// The scenarios, as (key, pause after it).
pub fn scenario(name: &str) -> Option<Vec<(Key, Duration)>> {
    let ms = Duration::from_millis;
    Some(match name {
        // Option+e then x (no composition), then Option+e then e (é).
        "dead-key" => vec![
            (option_down(E, "e"), ms(60)),
            (option_up(E, "e"), ms(120)),
            (down(X, "x"), ms(60)),
            (up(X, "x"), ms(400)),
            (option_down(E, "e"), ms(60)),
            (option_up(E, "e"), ms(120)),
            (down(E, "e"), ms(60)),
            (up(E, "e"), ms(400)),
        ],
        // j held for about a second: a press, then key repeats every 40 ms (macOS's fast repeat rate is 30 ms).
        "hold-j" => {
            let mut keys = vec![(down(J, "j"), ms(300))];
            keys.extend((0..20).map(|_| (Key { repeat: true, ..down(J, "j") }, ms(40))));
            keys.push((up(J, "j"), ms(400)));
            keys
        }
        _ => return None,
    })
}

/// Sends one key event to `window`, on the main thread.
fn send(window: &NSWindow, key: Key) -> Result<(), String> {
    let kind = if key.up { NSEventType::KeyUp } else { NSEventType::KeyDown };
    let flags = if key.option { NSEventModifierFlags::Option } else { NSEventModifierFlags::empty() };
    let event = NSEvent::keyEventWithType_location_modifierFlags_timestamp_windowNumber_context_characters_charactersIgnoringModifiers_isARepeat_keyCode(
        kind,
        NSPoint::new(0.0, 0.0),
        flags,
        NSProcessInfo::processInfo().systemUptime(),
        window.windowNumber(),
        None,
        &NSString::from_str(key.chars),
        &NSString::from_str(key.plain),
        key.repeat,
        key.code,
    )
    .ok_or("NSEvent refused the key event")?;
    // The text input (dead keys, press-and-hold) runs in the first responder's input context, which AppKit
    // activates only for the key window: activate it, so the events are handled as in a window the person typed in.
    if let Some(view) = window.firstResponder().and_then(|r| r.downcast::<NSView>().ok())
        && let Some(context) = view.inputContext()
    {
        context.activate();
    }
    window.sendEvent(&event);
    Ok(())
}

/// Plays a scenario into the window, one event at a time with its pause, so WebKit handles each as typed.
pub async fn play(window: tauri::WebviewWindow, keys: Vec<(Key, Duration)>) -> Result<(), String> {
    for (key, pause) in keys {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let w = window.clone();
        window
            .run_on_main_thread(move || {
                let result = (|| {
                    let _ = MainThreadMarker::new().ok_or("not on the main thread")?;
                    let ptr = w.ns_window().map_err(|e| e.to_string())?;
                    // SAFETY: Tauri's NSWindow pointer is valid while the window lives; we are on the main thread.
                    let ns_window = unsafe { &*ptr.cast::<NSWindow>() };
                    send(ns_window, key)
                })();
                let _ = tx.send(result);
            })
            .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())??;
        tokio::time::sleep(pause).await;
    }
    Ok(())
}
