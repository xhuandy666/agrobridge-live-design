//! Opt-in Tauri IPC smoke test. Run with the embedded production frontend and
//! timestamped fixture events. The only output is the client's own diagnostic log.
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Value, json};
use tauri::{AppHandle, Manager, WebviewWindow, ipc::Channel};

struct Fixture {
    events: Vec<Value>,
    destination: PathBuf,
}

#[tauri::command]
fn settings() -> Value {
    json!({"supported":true, "hasKey":true, "model":agrobridge_core::DEFAULT_MODEL, "team":false, "detectSource":false})
}

#[tauri::command]
fn playback_devices() -> Value {
    json!([{"id":"whatsapp","name":"Local replay","isDefault":true}])
}

#[tauri::command]
fn window_frame() {}

#[tauri::command]
fn window_opacity() {}

#[tauri::command]
fn fixture_visibility(hidden: bool) {
    println!("Fixture hidden={hidden}");
}

#[tauri::command]
fn shortcut_settings() -> Value {
    json!([])
}

#[tauri::command]
fn copy_text(
    app: AppHandle,
    fixture: tauri::State<'_, Fixture>,
    value: String,
) -> Result<(), String> {
    let rows: Vec<Value> = serde_json::from_str(&value).map_err(|e| e.to_string())?;
    if rows.last().is_none_or(|r| r["type"] != "summary")
        || rows
            .iter()
            .any(|r| r.get("text").is_some() || r.get("english").is_some())
    {
        return Err("Expected diagnostics only".into());
    }
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&fixture.destination)
        .and_then(|mut file| file.write_all(value.as_bytes()))
        .map_err(|e| e.to_string())?;
    let count = |name: &str| rows.iter().filter(|r| r["type"] == name).count();
    println!(
        "Native IPC: {} requested, {} final, {} readable, {} final frame opportunities",
        count("requested"),
        count("final"),
        count("readableOpportunity"),
        count("finalOpportunity")
    );
    let expected = fixture
        .events
        .iter()
        .filter(|e| e["finalText"] == true)
        .count();
    let eligible = fixture
        .events
        .iter()
        .filter(|e| {
            e["finalText"] == true
                && e["text"].as_str().is_some_and(|s| {
                    s.replace("[听不清]", "")
                        .chars()
                        .any(|c| ('\u{3400}'..='\u{9fff}').contains(&c))
                })
        })
        .count();
    app.exit(
        if count("final") == expected && eligible > 0 && count("finalOpportunity") >= eligible {
            0
        } else {
            2
        },
    );
    Ok(())
}

#[tauri::command]
async fn start_translation(
    window: WebviewWindow,
    fixture: tauri::State<'_, Fixture>,
    events: Channel<Value>,
) -> Result<(), String> {
    let start = tokio::time::Instant::now();
    for event in &fixture.events {
        let at = event["atMs"].as_u64().ok_or("Missing timestamp")?;
        tokio::time::sleep_until(start + Duration::from_millis(at)).await;
        events.send(event.clone()).map_err(|e| e.to_string())?;
    }
    tokio::time::sleep(Duration::from_millis(700)).await;
    window
        .eval(
            r#"
        document.querySelector('.statusrow .status')?.click();
        const wait = setInterval(() => {
          const button = document.querySelector('.statusstrip .pop-action');
          if (button) { clearInterval(wait); button.click(); }
        }, 50);
    "#,
        )
        .map_err(|e| e.to_string())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let paths: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).collect();
    let [input, destination] = paths.as_slice() else {
        return Err("Expected <events.jsonl> <new-diagnostics.json>".into());
    };
    if destination.exists() {
        return Err("Choose a new diagnostic file".into());
    }
    let events = std::fs::read_to_string(input)?
        .lines()
        .map(serde_json::from_str::<Value>)
        .collect::<Result<Vec<_>, _>>()?;
    let timeout = events
        .iter()
        .filter_map(|e| e["atMs"].as_u64())
        .max()
        .ok_or("No timed events")?;
    if timeout > 4 * 3600 * 1000 {
        return Err("Fixture exceeds four hours".into());
    }
    let mut context = tauri::generate_context!();
    let config = context.config_mut();
    config.identifier = "com.agrobridge.harness".into();
    config.build.dev_url = None;
    for window in &mut config.app.windows {
        window.title = "AgroBridge · Local replay".into();
        window.focus = false;
        window.always_on_top = true;
        window.skip_taskbar = true;
    }
    tauri::Builder::default()
        .manage(Fixture {
            events,
            destination: destination.clone(),
        })
        .invoke_handler(tauri::generate_handler![
            settings,
            playback_devices,
            window_frame,
            window_opacity,
            fixture_visibility,
            shortcut_settings,
            start_translation,
            copy_text
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            if let Some(window) = app.get_webview_window("main") {
                window.set_ignore_cursor_events(true)?;
            }
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(timeout + 15_000)).await;
                eprintln!("Timed out waiting for the desktop diagnostics");
                handle.exit(2);
            });
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Finished) {
                let _ = webview.eval(
                    r#"
                    const visibility = () => window.__TAURI_INTERNALS__.invoke('fixture_visibility', { hidden: document.hidden });
                    document.addEventListener('visibilitychange', visibility);
                    visibility();
                    const timer = setInterval(() => {
                      const button = document.querySelector('.setup .btn.primary:not(:disabled)');
                      if (button && !document.hidden) { clearInterval(timer); button.click(); }
                    }, 50);
                "#,
                );
            }
        })
        .run(context)?;
    Ok(())
}
