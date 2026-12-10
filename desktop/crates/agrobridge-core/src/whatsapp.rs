use std::collections::{HashMap, HashSet};
use std::mem::{size_of, zeroed};
use std::path::Path;

use wasapi::{DeviceEnumerator, Direction, SessionState};
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE, RECT};
use windows_sys::Win32::Storage::Packaging::Appx::GetPackageFamilyName;
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW;
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
};

const PACKAGE: &str = "5319275a.whatsappdesktop_cv1g1gvanyjgm";

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

#[link(name = "ntdll")]
unsafe extern "system" {
    fn RtlGetVersion(version: *mut OSVERSIONINFOW) -> i32;
}

pub(crate) fn supported() -> bool {
    let mut version: OSVERSIONINFOW = unsafe { zeroed() };
    version.dwOSVersionInfoSize = size_of::<OSVERSIONINFOW>() as u32;
    (unsafe { RtlGetVersion(&mut version) }) == 0 && version.dwBuildNumber >= 20_348
}

fn process_table() -> Option<(HashMap<u32, u32>, Vec<u32>)> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return None;
    }
    let snapshot = Handle(snapshot);
    let mut entry: PROCESSENTRY32W = unsafe { zeroed() };
    entry.dwSize = size_of::<PROCESSENTRY32W>() as u32;
    let mut available = unsafe { Process32FirstW(snapshot.0, &mut entry) } != 0;
    let mut parents = HashMap::new();
    let mut verified = Vec::new();
    while available {
        let pid = entry.th32ProcessID;
        let len = entry
            .szExeFile
            .iter()
            .position(|&code| code == 0)
            .unwrap_or(entry.szExeFile.len());
        let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
        parents.insert(pid, entry.th32ParentProcessID);
        if name.eq_ignore_ascii_case("WhatsApp.exe") && is_whatsapp(pid) {
            verified.push(pid);
        }
        available = unsafe { Process32NextW(snapshot.0, &mut entry) } != 0;
    }
    Some((parents, verified))
}

pub(crate) fn is_whatsapp(pid: u32) -> bool {
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return false;
    }
    let handle = Handle(handle);
    let mut image = [0u16; 1024];
    let mut image_size = image.len() as u32;
    let mut package = [0u16; 256];
    let mut package_size = package.len() as u32;
    if unsafe { QueryFullProcessImageNameW(handle.0, 0, image.as_mut_ptr(), &mut image_size) } == 0
        || unsafe { GetPackageFamilyName(handle.0, &mut package_size, package.as_mut_ptr()) } != 0
    {
        return false;
    }
    let image = String::from_utf16_lossy(&image[..image_size as usize]);
    let family = String::from_utf16_lossy(&package[..package_size.saturating_sub(1) as usize]);
    family.eq_ignore_ascii_case(PACKAGE)
        && Path::new(&image)
            .file_name()
            .is_some_and(|name| name.to_string_lossy().eq_ignore_ascii_case("WhatsApp.exe"))
}

fn ancestry(mut pid: u32, parents: &HashMap<u32, u32>, roots: &HashSet<u32>) -> Option<u32> {
    // Limit traversal even if a process snapshot contains a reused parent PID.
    let mut root = None;
    for _ in 0..64 {
        if roots.contains(&pid) {
            root = Some(pid);
        }
        let Some(&parent) = parents.get(&pid) else {
            break;
        };
        if parent == pid || parent == 0 {
            break;
        }
        pid = parent;
    }
    root
}

pub(crate) fn discover(enumerator: &DeviceEnumerator) -> Option<(u32, bool)> {
    let (parents, verified) = process_table()?;
    let verified: HashSet<_> = verified.into_iter().collect();
    let roots: HashSet<_> = verified
        .iter()
        .copied()
        .filter_map(|pid| ancestry(pid, &parents, &verified))
        .collect();
    let mut active = HashSet::new();
    let devices = enumerator.get_device_collection(Direction::Render).ok()?;
    for device in (&devices).into_iter().flatten() {
        let Ok(sessions) = device
            .get_iaudiosessionmanager()
            .and_then(|manager| manager.get_audiosessionenumerator())
        else {
            continue;
        };
        for session in (&sessions).into_iter().flatten() {
            if session.get_state().ok() == Some(SessionState::Active)
                && let Ok(pid) = session.get_process_id()
                && let Some(root) = ancestry(pid, &parents, &roots)
            {
                active.insert(root);
            }
        }
    }
    match active.len() {
        1 => active.into_iter().next().map(|pid| (pid, true)),
        0 if roots.len() == 1 => roots.into_iter().next().map(|pid| (pid, false)),
        _ => None,
    }
}

pub(crate) fn bounds() -> Option<[i32; 4]> {
    struct Search {
        result: Option<[i32; 4]>,
    }
    unsafe extern "system" fn inspect(
        window: windows_sys::Win32::Foundation::HWND,
        data: isize,
    ) -> i32 {
        if unsafe { IsWindowVisible(window) } == 0 || unsafe { IsIconic(window) } != 0 {
            return 1;
        }
        let mut pid = 0;
        unsafe { GetWindowThreadProcessId(window, &mut pid) };
        if !is_whatsapp(pid) {
            return 1;
        }
        let mut rect: RECT = unsafe { zeroed() };
        if unsafe { GetWindowRect(window, &mut rect) } == 0 || rect.right - rect.left < 200 {
            return 1;
        }
        let search = unsafe { &mut *(data as *mut Search) };
        search.result = Some([rect.left, rect.top, rect.right, rect.bottom]);
        0
    }
    let mut search = Search { result: None };
    unsafe { EnumWindows(Some(inspect), (&mut search as *mut Search) as isize) };
    search.result
}
