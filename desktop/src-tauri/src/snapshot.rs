//! A PNG of what the window's WKWebView composited, taken by WebKit itself (`takeSnapshot`), so the spike's visual
//! checks need no Screen Recording grant. It shows the page as drawn (glyphs, widths, the renderer's output, inline
//! IME text), not system windows over it (the IME candidate list, menus).

use block2::RcBlock;
use objc2::rc::Retained;
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
use objc2_foundation::{NSDictionary, NSError};
use objc2_web_kit::WKWebView;
use tauri::{Runtime, WebviewWindow};
use tokio::sync::oneshot;

/// Snapshots the window's page and returns it as PNG bytes.
pub async fn png<R: Runtime>(window: &WebviewWindow<R>) -> Result<Vec<u8>, String> {
    let (tx, rx) = oneshot::channel::<Result<Vec<u8>, String>>();
    window
        .with_webview(move |webview| {
            let tx = std::sync::Mutex::new(Some(tx));
            let done = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
                // SAFETY: WebKit passes either a valid image or a valid error, retained for the block's call.
                let result = unsafe { Retained::retain(image) }.ok_or_else(|| {
                    unsafe { Retained::retain(error) }
                        .map(|e| e.localizedDescription().to_string())
                        .unwrap_or_else(|| "no image and no error".into())
                });
                let result = result.and_then(|image| encode(&image));
                if let Some(tx) = tx.lock().ok().and_then(|mut t| t.take()) {
                    let _ = tx.send(result);
                }
            });
            // SAFETY: on macOS Tauri's platform webview is a WKWebView, and this closure runs on the main thread.
            unsafe {
                let wk = &*(webview.inner() as *const WKWebView);
                wk.takeSnapshotWithConfiguration_completionHandler(None, &done);
            }
        })
        .map_err(|e| format!("cannot reach the webview: {e}"))?;
    tokio::time::timeout(std::time::Duration::from_secs(5), rx)
        .await
        .map_err(|_| "no snapshot within 5 s".to_string())?
        .map_err(|_| "the snapshot was dropped".to_string())?
}

fn encode(image: &NSImage) -> Result<Vec<u8>, String> {
    let tiff = image.TIFFRepresentation().ok_or("the snapshot has no bitmap")?;
    let rep = NSBitmapImageRep::imageRepWithData(&tiff).ok_or("the snapshot's bitmap is unreadable")?;
    // SAFETY: an empty properties dictionary is valid for every file type.
    let png = unsafe { rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new()) }
        .ok_or("cannot encode the snapshot as PNG")?;
    Ok(png.to_vec())
}
