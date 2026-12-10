use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::System::Variant::VARIANT;
use windows::Win32::UI::Accessibility::{
    CUIAutomation8, IUIAutomation, IUIAutomation2, IUIAutomationCondition, TreeScope_Descendants,
    UIA_ButtonControlTypeId, UIA_ControlTypePropertyId, UIA_IsEnabledPropertyId,
    UIA_IsOffscreenPropertyId, UIA_NamePropertyId,
};
use windows::core::{BSTR, Interface, Result};
use windows_sys::Win32::Foundation::HWND as RawWindow;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowThreadProcessId, IsWindowVisible,
};

use crate::{CallSignal, whatsapp};

const ACCEPT: &[&str] = &[
    "Accept call",
    "Answer call",
    "Accept voice call",
    "Answer voice call",
    "Accept video call",
    "Answer video call",
    "接听",
    "接听来电",
    "接听通话",
    "接听语音通话",
    "接听视频通话",
    "接聽來電",
];
const DECLINE: &[&str] = &[
    "Decline call",
    "Reject call",
    "Decline voice call",
    "Decline video call",
    "拒接",
    "拒接来电",
    "拒绝通话",
    "拒絕來電",
];
const END: &[&str] = &[
    "End call",
    "End voice call",
    "End video call",
    "Hang up",
    "结束通话",
    "结束语音通话",
    "结束视频通话",
    "掛斷",
    "結束通話",
];

struct Apartment;

impl Apartment {
    fn enter() -> Option<Self> {
        wasapi::initialize_mta().ok().ok()?;
        Some(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        // All UI Automation objects are released before the apartment guard.
        unsafe { wasapi::deinitialize() };
    }
}

pub(crate) fn call_signal() -> CallSignal {
    if !whatsapp::supported() {
        return CallSignal::None;
    }
    let Some(_apartment) = Apartment::enter() else {
        return CallSignal::None;
    };
    probe().unwrap_or(CallSignal::None)
}

fn probe() -> Result<CallSignal> {
    let automation: IUIAutomation =
        unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)? };
    if let Ok(timeout) = automation.cast::<IUIAutomation2>() {
        unsafe {
            timeout.SetConnectionTimeout(350)?;
            timeout.SetTransactionTimeout(350)?;
        }
    }

    let accept = buttons(&automation, ACCEPT)?;
    let decline = buttons(&automation, DECLINE)?;
    let end = buttons(&automation, END)?;
    let mut active_call = false;
    for window in whatsapp_windows() {
        let Ok(root) = (unsafe { automation.ElementFromHandle(HWND(window)) }) else {
            continue;
        };
        // A chat can contain words such as “accept”. Only enabled buttons in
        // the verified desktop process are inspected, and incoming calls
        // require both call controls in the same window.
        if unsafe { root.FindFirst(TreeScope_Descendants, &accept).is_ok() }
            && unsafe { root.FindFirst(TreeScope_Descendants, &decline).is_ok() }
        {
            return Ok(CallSignal::Incoming);
        }
        active_call |= unsafe { root.FindFirst(TreeScope_Descendants, &end).is_ok() };
    }
    Ok(if active_call {
        CallSignal::Connected
    } else {
        CallSignal::None
    })
}

fn buttons(automation: &IUIAutomation, labels: &[&str]) -> Result<IUIAutomationCondition> {
    let labels = labels
        .iter()
        .map(|label| unsafe {
            automation
                .CreatePropertyCondition(UIA_NamePropertyId, &VARIANT::from(BSTR::from(*label)))
                .map(Some)
        })
        .collect::<Result<Vec<_>>>()?;
    unsafe {
        let named = automation.CreateOrConditionFromNativeArray(&labels)?;
        let button = automation.CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &VARIANT::from(UIA_ButtonControlTypeId.0),
        )?;
        let visible =
            automation.CreatePropertyCondition(UIA_IsOffscreenPropertyId, &VARIANT::from(false))?;
        let enabled =
            automation.CreatePropertyCondition(UIA_IsEnabledPropertyId, &VARIANT::from(true))?;
        automation.CreateAndConditionFromNativeArray(&[
            Some(named),
            Some(button),
            Some(visible),
            Some(enabled),
        ])
    }
}

fn whatsapp_windows() -> Vec<RawWindow> {
    unsafe extern "system" fn collect(window: RawWindow, data: isize) -> i32 {
        if unsafe { IsWindowVisible(window) } != 0 {
            let mut pid = 0;
            unsafe { GetWindowThreadProcessId(window, &mut pid) };
            if whatsapp::is_whatsapp(pid) {
                let windows = unsafe { &mut *(data as *mut Vec<RawWindow>) };
                windows.push(window);
            }
        }
        1
    }
    let mut windows = Vec::new();
    unsafe {
        EnumWindows(
            Some(collect),
            (&mut windows as *mut Vec<RawWindow>) as isize,
        )
    };
    windows
}
