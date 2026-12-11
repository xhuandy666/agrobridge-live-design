use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{App, AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, State, WindowEvent};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::Translation;

const SHORTCUTS: [(&str, &str); 5] = [
    ("visibility", "Alt+Space"),
    ("passthrough", "Alt+S"),
    ("workbench", "Alt+W"),
    ("copy", "Alt+C"),
    ("pause", "Alt+P"),
];

#[derive(Clone, Serialize)]
pub struct Binding {
    action: String,
    keys: String,
    registered: bool,
}

#[derive(Default)]
pub struct Shortcuts(Mutex<BTreeMap<String, Binding>>);

pub fn setup(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    let show = MenuItem::with_id(app, "show", "显示字幕", true, None::<&str>)?;
    let unlock = MenuItem::with_id(app, "unlock", "关闭点击穿透", true, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", "暂停采音", true, None::<&str>)?;
    let workbench = MenuItem::with_id(app, "workbench", "询盘工作台", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出 AgroBridge Live", true, None::<&str>)?;
    let tray_menu = Menu::with_items(app, &[&show, &unlock, &pause, &workbench, &quit])?;
    let mut tray = TrayIconBuilder::new()
        .menu(&tray_menu)
        .tooltip("AgroBridge Live")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_window(app, true),
            "unlock" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_ignore_cursor_events(false);
                }
                let _ = app.emit_to("main", "desktop-action", "unlock");
                show_window(app, false);
            }
            "pause" => pause_capture(app),
            "workbench" => {
                show_window(app, true);
                let _ = app.emit_to("main", "desktop-action", "workbench");
            }
            "quit" => app.exit(0),
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    if let Some(window) = app.get_webview_window("main") {
        let handle = app.handle().clone();
        let move_revision = Arc::new(AtomicU64::new(0));
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                pause_capture(&handle);
                if let Some(window) = handle.get_webview_window("main") {
                    let _ = window.hide();
                }
            } else if matches!(event, WindowEvent::Moved(_)) && cfg!(windows) {
                let revision = move_revision.fetch_add(1, Ordering::Relaxed) + 1;
                let pending = Arc::clone(&move_revision);
                let app = handle.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    if pending.load(Ordering::Relaxed) == revision {
                        let _ = tauri::async_runtime::spawn_blocking(move || snap(&app)).await;
                    }
                });
            }
        });
    }
    let handle = app.handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = handle.state::<Shortcuts>();
        if let Ok(mut shortcuts) = state.0.lock() {
            for (action, keys) in SHORTCUTS {
                shortcuts.entry(action.into()).or_insert_with(|| Binding {
                    action: action.into(),
                    keys: keys.into(),
                    registered: bind(&handle, action, keys).is_ok(),
                });
            }
        }
    });
    Ok(())
}

pub(crate) fn show_window(app: &AppHandle, focus: bool) {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.show();
        if focus {
            let _ = window.set_focus();
        }
    }
}

fn pause_capture(app: &AppHandle) {
    if let Ok(running) = app.state::<Translation>().0.lock()
        && let Some(running) = running.as_ref()
    {
        running.abort.cancel();
    }
}

fn bind(app: &AppHandle, action: &str, keys: &str) -> Result<(), String> {
    let shortcut: Shortcut = keys
        .parse()
        .map_err(|_| "快捷键格式无效，例如 Alt+Shift+S。")?;
    let action = action.to_owned();
    app.global_shortcut()
        .on_shortcut(shortcut, move |app, _, event| {
            if event.state != ShortcutState::Pressed {
                return;
            }
            if action == "visibility" {
                if let Some(window) = app.get_webview_window("main") {
                    if window.is_visible().unwrap_or(false)
                        && !window.is_minimized().unwrap_or(false)
                    {
                        let _ = window.hide();
                    } else {
                        show_window(app, false);
                    }
                }
            } else {
                if action == "workbench" {
                    show_window(app, true);
                }
                if action == "pause"
                    && app
                        .state::<Translation>()
                        .0
                        .lock()
                        .ok()
                        .is_some_and(|slot| slot.is_some())
                {
                    pause_capture(app);
                } else {
                    let _ = app.emit_to("main", "desktop-action", action.clone());
                }
            }
        })
        .map_err(|_| "快捷键无法注册，可能已被系统或其他软件占用。".into())
}

#[tauri::command]
pub async fn shortcut_settings(state: State<'_, Shortcuts>) -> Result<Vec<Binding>, String> {
    state
        .0
        .lock()
        .map(|settings| settings.values().cloned().collect())
        .map_err(|_| "无法读取快捷键。".into())
}

#[tauri::command]
pub async fn set_shortcut(
    app: AppHandle,
    state: State<'_, Shortcuts>,
    action: String,
    keys: String,
) -> Result<Vec<Binding>, String> {
    if !SHORTCUTS.iter().any(|(known, _)| *known == action) {
        return Err("未知快捷键操作。".into());
    }
    let keys = keys.trim();
    let mut settings = state.0.lock().map_err(|_| "无法更新快捷键。".to_string())?;
    if let Some(old) = settings.get(&action)
        && old.registered
        && old.keys.parse::<Shortcut>().ok() == keys.parse::<Shortcut>().ok()
    {
        return Ok(settings.values().cloned().collect());
    }
    if !keys.is_empty() {
        bind(&app, &action, keys)?;
    }
    if let Some(old) = settings.get(&action)
        && old.registered
        && let Ok(shortcut) = old.keys.parse::<Shortcut>()
        && app.global_shortcut().unregister(shortcut).is_err()
    {
        if let Ok(new) = keys.parse::<Shortcut>() {
            let _ = app.global_shortcut().unregister(new);
        }
        return Err("无法解除旧快捷键，已保留原设置。".into());
    }
    settings.insert(
        action.clone(),
        Binding {
            action,
            keys: keys.into(),
            registered: !keys.is_empty(),
        },
    );
    Ok(settings.values().cloned().collect())
}

/// 按锚点调整窗口尺寸：底边、顶边、右上角或工作区居中，并始终留在工作区内。
#[tauri::command]
pub fn window_frame(
    window: tauri::WebviewWindow,
    width: f64,
    height: f64,
    anchor: String,
) -> Result<(), String> {
    let failure = || "无法调整字幕窗口。".to_string();
    let scale = window.scale_factor().map_err(|_| failure())?;
    let position = window.inner_position().map_err(|_| failure())?;
    let size = window.inner_size().map_err(|_| failure())?;
    let area = window
        .current_monitor()
        .ok()
        .flatten()
        .map(|monitor| *monitor.work_area());

    let mut width = width.round().max(1.0);
    let mut height = height.round().max(1.0);
    if let Some(area) = &area {
        width = width.min(f64::from(area.size.width) / scale);
        height = height.min(f64::from(area.size.height) / scale);
    }
    let (w, h) = (width * scale, height * scale);
    let (left, top) = (f64::from(position.x), f64::from(position.y));
    let (right, bottom) = (left + f64::from(size.width), top + f64::from(size.height));

    let (mut x, mut y) = match (anchor.as_str(), &area) {
        ("center", Some(area)) => {
            let (origin_x, origin_y) = (f64::from(area.position.x), f64::from(area.position.y));
            let (area_w, area_h) = (f64::from(area.size.width), f64::from(area.size.height));
            (
                origin_x + (area_w - w) / 2.0,
                origin_y + (area_h - h) / 2.0,
            )
        }
        ("center", None) => (
            left + (f64::from(size.width) - w) / 2.0,
            top + (f64::from(size.height) - h) / 2.0,
        ),
        ("top", _) => ((left + right - w) / 2.0, top),
        ("topRight", _) => (right - w, top),
        _ => ((left + right - w) / 2.0, bottom - h),
    };
    if let Some(area) = &area {
        let (origin_x, origin_y) = (f64::from(area.position.x), f64::from(area.position.y));
        let far_x = origin_x + f64::from(area.size.width) - w;
        let far_y = origin_y + f64::from(area.size.height) - h;
        x = x.clamp(origin_x, far_x.max(origin_x));
        y = y.clamp(origin_y, far_y.max(origin_y));
    }

    window
        .set_size(LogicalSize::new(width, height))
        .map_err(|_| failure())?;
    window
        .set_position(PhysicalPosition::new(x.round() as i32, y.round() as i32))
        .map_err(|_| failure())?;
    Ok(())
}

#[tauri::command]
pub fn hide_window(window: tauri::WebviewWindow) {
    let _ = window.hide();
}

#[tauri::command]
pub fn set_passthrough(window: tauri::WebviewWindow, enabled: bool) -> Result<(), String> {
    window
        .set_ignore_cursor_events(enabled)
        .map_err(|_| "无法切换点击穿透。".into())
}

fn snap(app: &AppHandle) {
    let Some(target) = agrobridge_core::whatsapp_bounds() else {
        return;
    };
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let (Ok(position), Ok(size), Ok(scale)) = (
        window.outer_position(),
        window.outer_size(),
        window.scale_factor(),
    ) else {
        return;
    };
    let edge = (16.0 * scale).round() as i32;
    let mut x = position.x;
    let mut y = position.y;
    for aligned in [target[0], target[2] - size.width as i32] {
        if (x - aligned).abs() <= edge {
            x = aligned;
            break;
        }
    }
    for aligned in [target[1] - size.height as i32, target[3], target[1]] {
        if (y - aligned).abs() <= edge {
            y = aligned;
            break;
        }
    }
    if (x, y) != (position.x, position.y) {
        let _ = window.set_position(PhysicalPosition::new(x, y));
    }
}

#[tauri::command]
pub fn show_source_reminder(app: AppHandle) {
    show_window(&app, false);
}

#[tauri::command]
pub fn window_opacity(window: tauri::WebviewWindow, percent: u8) -> Result<(), String> {
    let percent = percent.clamp(40, 98);
    let failure = || "无法调整窗口透明度。".to_string();
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GWL_EXSTYLE, GetWindowLongPtrW, LWA_ALPHA, SetLayeredWindowAttributes,
            SetWindowLongPtrW, WS_EX_LAYERED,
        };
        let hwnd = window.hwnd().map_err(|_| failure())?.0 as _;
        let style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) };
        if style & (WS_EX_LAYERED as isize) == 0 {
            unsafe { SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED as isize) };
        }
        if unsafe {
            SetLayeredWindowAttributes(hwnd, 0, (u16::from(percent) * 255 / 100) as u8, LWA_ALPHA)
        } == 0
        {
            return Err(failure());
        }
    }
    #[cfg(target_os = "macos")]
    window
        .with_webview(move |webview| {
            use objc2::{msg_send, runtime::AnyObject};
            let ns_window = webview.ns_window().cast::<AnyObject>();
            if !ns_window.is_null() {
                let _: () =
                    unsafe { msg_send![ns_window, setAlphaValue: f64::from(percent) / 100.0] };
            }
        })
        .map_err(|_| failure())?;
    Ok(())
}
