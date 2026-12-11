#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod credentials;
mod dictionaries;
mod records;
mod storage;
mod window;

use agrobridge_core::{
    Accent, ConnectionSettings, DEFAULT_MODEL, Event, Failure, PilotSettings, PlaybackDevice,
    TranslationMode, list_playback_devices, run_translation,
};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, State, ipc::Channel};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tokio_util::sync::CancellationToken;

#[derive(Default, Clone)]
struct Translation(Arc<Mutex<Option<Running>>>);

struct Running {
    end: CancellationToken,
    abort: CancellationToken,
    profile: Arc<RwLock<PilotSettings>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    supported: bool,
    has_key: bool,
    model: String,
    team: bool,
    detect_source: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StartOptions {
    device_id: String,
    cloud_vad: bool,
    accent: Accent,
    customer: String,
}

const OPENAI_KEY: &str = "OpenAI Realtime";
const TEAM_KEY: &str = "Team gateway access";

fn model_id() -> Result<String, String> {
    let model = std::env::var("AGROBRIDGE_REALTIME_MODEL").unwrap_or_else(|_| DEFAULT_MODEL.into());
    if model.is_empty()
        || model.len() > 100
        || !model
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        return Err("AGROBRIDGE_REALTIME_MODEL 包含无效的模型名称。".into());
    }
    Ok(model)
}

fn gateway() -> Result<Option<String>, String> {
    match std::env::var("AGROBRIDGE_TEAM_WS") {
        Ok(url) if url.starts_with("wss://") => Ok(Some(url)),
        Ok(_) => Err("团队网关需要使用 wss:// 地址。".into()),
        Err(_) => Ok(None),
    }
}

fn credential_name(team: bool) -> &'static str {
    if team { TEAM_KEY } else { OPENAI_KEY }
}

#[tauri::command]
async fn settings() -> Result<Settings, String> {
    let model = model_id()?;
    let team = gateway()?.is_some();
    let supported = cfg!(any(windows, target_os = "macos"));
    let has_key = if supported {
        tauri::async_runtime::spawn_blocking(move || credentials::read(credential_name(team)))
            .await
            .map_err(|_| credentials::error())??
            .is_some()
    } else {
        false
    };
    Ok(Settings {
        supported,
        has_key,
        model,
        team,
        detect_source: cfg!(windows),
    })
}

#[tauri::command]
async fn playback_devices() -> Result<Vec<PlaybackDevice>, String> {
    tauri::async_runtime::spawn_blocking(list_playback_devices)
        .await
        .map_err(|_| Failure::Capture.to_string())?
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn active_source() -> agrobridge_core::CallSignal {
    tauri::async_runtime::spawn_blocking(agrobridge_core::whatsapp_call_signal)
        .await
        .unwrap_or_default()
}

#[tauri::command]
async fn save_key(api_key: String) -> Result<(), String> {
    let api_key = api_key.trim().to_owned();
    let team = gateway()?.is_some();
    let format_ok = if team {
        api_key.starts_with("agb_")
    } else {
        api_key.starts_with("sk-")
    };
    if !format_ok || api_key.len() > 1024 || !api_key.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err("凭据格式无效。".into());
    }
    tauri::async_runtime::spawn_blocking(move || credentials::save(credential_name(team), &api_key))
        .await
        .map_err(|_| credentials::error())?
}

#[tauri::command]
async fn clear_key() -> Result<(), String> {
    let team = gateway()?.is_some();
    tauri::async_runtime::spawn_blocking(move || credentials::clear(credential_name(team)))
        .await
        .map_err(|_| credentials::error())?
}

#[tauri::command]
fn start_translation(
    app: AppHandle,
    state: State<'_, Translation>,
    options: StartOptions,
    events: Channel<Event>,
) -> Result<(), String> {
    if options.device_id.is_empty() {
        return Err("请选择 WhatsApp 通话使用的音源。".into());
    }
    if options.customer.chars().count() > 96 {
        return Err("客户名称过长。".into());
    }
    let model = model_id()?;
    let gateway = gateway()?;
    let state = state.inner().clone();
    let profile = Arc::new(RwLock::new(PilotSettings {
        accent: options.accent,
        ..PilotSettings::default()
    }));
    let end = CancellationToken::new();
    let abort = CancellationToken::new();
    {
        let mut current = state.0.lock().map_err(|_| session_error())?;
        if current.is_some() {
            return Err("当前翻译会话仍在运行。".into());
        }
        *current = Some(Running {
            end: end.clone(),
            abort: abort.clone(),
            profile: Arc::clone(&profile),
        });
    }
    tauri::async_runtime::spawn(async move {
        let is_paused = abort.clone();
        let result = async {
            let (credential, vocabulary) = tauri::async_runtime::spawn_blocking({
                let team = gateway.is_some();
                move || {
                    let credential = credentials::read(credential_name(team))?
                        .ok_or("请先保存语音服务凭据。")?;
                    let vocab = if options.cloud_vad {
                        PilotSettings::default()
                    } else {
                        dictionaries::settings(&app, options.accent, &options.customer)?
                    };
                    Ok::<_, String>((credential, vocab))
                }
            })
            .await
            .map_err(|_| (Failure::Authorization, credentials::error()))?
            .map_err(|message| (Failure::Authorization, message))?;
            let mode = if options.cloud_vad {
                TranslationMode::Cloud
            } else {
                {
                    let mut current = profile
                        .write()
                        .map_err(|_| (Failure::Configuration, session_error()))?;
                    let accent = current.accent;
                    *current = PilotSettings {
                        accent,
                        ..vocabulary
                    };
                }
                TranslationMode::Pilot(profile)
            };
            run_translation(
                options.device_id,
                ConnectionSettings {
                    model,
                    credential,
                    gateway,
                },
                mode,
                end,
                abort,
                |event| events.send(event).map_err(|_| Failure::WindowClosed),
            )
            .await
            .map_err(|error| {
                let message = error.to_string();
                (error, message)
            })
        }
        .await;
        if let Ok(mut current) = state.0.lock() {
            *current = None;
        }
        let _ = events.send(if is_paused.is_cancelled() {
            Event::Paused
        } else {
            match result {
                Ok(()) => Event::Stopped,
                Err((code, message)) => Event::Error { code, message },
            }
        });
    });
    Ok(())
}

#[tauri::command]
fn stop_translation(state: State<'_, Translation>, pause: bool) -> Result<(), String> {
    if let Some(session) = state.0.lock().map_err(|_| session_error())?.as_ref() {
        if pause {
            session.abort.cancel();
        } else {
            session.end.cancel();
        }
    }
    Ok(())
}

#[tauri::command]
fn set_accent(state: State<'_, Translation>, accent: Accent) -> Result<(), String> {
    if let Some(session) = state.0.lock().map_err(|_| session_error())?.as_ref() {
        session.profile.write().map_err(|_| session_error())?.accent = accent;
    }
    Ok(())
}

fn session_error() -> String {
    "无法访问翻译会话，请关闭并重新打开应用。".into()
}

#[tauri::command]
fn copy_text(app: AppHandle, value: String) -> Result<(), String> {
    app.clipboard()
        .write_text(value)
        .map_err(|_| "无法写入系统剪贴板。".into())
}

fn main() {
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        window::show_window(app, true);
    }));

    builder
        .manage(Translation::default())
        .manage(dictionaries::Pending::default())
        .manage(window::Shortcuts::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(window::setup)
        .invoke_handler(tauri::generate_handler![
            settings,
            playback_devices,
            active_source,
            save_key,
            clear_key,
            copy_text,
            start_translation,
            stop_translation,
            set_accent,
            dictionaries::preview_dictionary,
            dictionaries::apply_dictionary,
            records::save_call,
            records::search_calls,
            records::get_call,
            records::clear_calls,
            records::export_call,
            window::window_frame,
            window::hide_window,
            window::window_opacity,
            window::show_source_reminder,
            window::set_passthrough,
            window::shortcut_settings,
            window::set_shortcut,
        ])
        .build(tauri::generate_context!())
        .expect("failed to start AgroBridge Live")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _event {
                window::show_window(_app, true);
            }
        });
}
