#[cfg(windows)]
mod call_reminder;
mod capture;
mod dialogue;
mod inquiry;
mod pilot;
mod pilot_link;
mod realtime;
#[cfg(feature = "replay")]
pub mod replay;
mod segment;
mod vocabulary;
#[cfg(windows)]
mod whatsapp;

pub use capture::{list_playback_devices, whatsapp_bounds};
pub use dialogue::{Accent, FieldKind, InquiryField};
pub use inquiry::{EvidenceLocation, InquiryStatus, Polarity};
pub use realtime::{ConnectionSettings, TranslationMode, run_translation};
pub use vocabulary::{BUILTIN_VERSION, PilotSettings, Term, prepare_vocabulary};

use serde::Serialize;

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CallSignal {
    #[default]
    None,
    Incoming,
    Connected,
}

pub fn whatsapp_call_signal() -> CallSignal {
    #[cfg(windows)]
    {
        call_reminder::call_signal()
    }
    #[cfg(not(windows))]
    {
        CallSignal::None
    }
}

pub const DEFAULT_MODEL: &str = "gpt-realtime-2.1-mini";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaybackDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Clone, Debug, thiserror::Error, Serialize)]
pub enum Failure {
    #[error("播放设备采音需要 Windows 11。")]
    Unsupported,
    #[error("无法确认 WhatsApp 播放进程，请打开 WhatsApp 后刷新音源，或手动选择系统声音。")]
    ApplicationCapture,
    #[error(
        "无法采集 WhatsApp 应用声音。请打开 WhatsApp 并在 macOS 系统设置中授权屏幕与系统录音。"
    )]
    MacCapture,
    #[error("无法从所选播放设备采音，请检查连接后重试。")]
    Capture,
    #[error("音频发送未能跟上播放速度，请检查网络后重试。")]
    Upload,
    #[error("连接 OpenAI Realtime 失败，请检查网络后重试。")]
    Network,
    #[error("OpenAI 未接受凭据或模型访问请求，请检查项目 API 密钥及模型权限。")]
    Authorization,
    #[error("OpenAI 暂时无法接受请求，请稍后重试。")]
    RateLimit,
    #[error("团队当天语音配额已用完。")]
    TeamQuota,
    #[error("OpenAI 会话配置与客户端不一致，请检查模型配置。")]
    Configuration,
    #[error("OpenAI 提前结束了翻译会话，请重试。")]
    Translation,
    #[error("翻译响应超时，请检查网络后重试。")]
    ResponseTimeout,
    #[error("语音连接写入超时，请检查网络。")]
    WriteTimeout,
    #[error("音频片段确认超时，请检查网络。")]
    CommitTimeout,
    #[error("字幕窗口已断开。")]
    WindowClosed,
}

#[derive(Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    Ready {
        model: String,
        at_ms: u64,
    },
    Audio {
        level: f32,
        sent_samples: u64,
        sent_packets: u64,
    },
    Stopping,
    Requested {
        sequence: u64,
        at_ms: u64,
        vad_start_ms: Option<u64>,
        vad_end_ms: Option<u64>,
    },
    PilotTiming {
        sequence: u64,
        revision: u32,
        stage: &'static str,
        at_ms: u64,
    },
    ServiceUsage {
        service: &'static str,
        input: Option<u64>,
        output: Option<u64>,
        cached: u64,
        seconds: Option<f64>,
    },
    Caption {
        sequence: u64,
        text: String,
        final_text: bool,
        at_ms: u64,
    },
    Gap {
        sequence: u64,
        at_ms: u64,
    },
    PilotCaption {
        sequence: u64,
        revision: u32,
        start_sample: u64,
        end_sample: u64,
        text: String,
        final_text: bool,
        at_ms: u64,
    },
    SourceTranscript {
        sequence: u64,
        revision: u32,
        text: String,
        at_ms: u64,
    },
    InquiryFields {
        sequence: u64,
        revision: u32,
        status: InquiryStatus,
        fields: Vec<InquiryField>,
        at_ms: u64,
    },
    PilotGap {
        first_sequence: u64,
        sequence: u64,
        start_sample: u64,
        end_sample: u64,
    },
    Recovery {
        queued_ms: u64,
        switching: bool,
    },
    Restored {
        model: String,
    },
    SourceStatus {
        recovering: bool,
    },
    Queue {
        pending: usize,
        buffered_ms: u64,
    },
    TransportRtt {
        millis: u64,
    },
    TransportIssue {
        code: Failure,
        at_ms: u64,
    },
    Usage {
        input: u64,
        output: u64,
        cached: u64,
        audio_input: u64,
        text_input: u64,
        cached_audio: u64,
        cached_text: u64,
        audio_output: u64,
        text_output: u64,
    },
    Vocabulary {
        version: String,
        entries: usize,
        characters: usize,
        tokens: usize,
    },
    Stopped,
    Paused,
    Error {
        code: Failure,
        message: String,
    },
}

impl Event {
    // Never forward raw provider payloads to diagnostics.
    pub(crate) fn service_usage(service: &'static str, usage: &serde_json::Value) -> Self {
        Self::ServiceUsage {
            service,
            input: usage["input_tokens"].as_u64(),
            output: usage["output_tokens"].as_u64(),
            cached: usage["input_tokens_details"]["cached_tokens"]
                .as_u64()
                .unwrap_or(0),
            seconds: usage["seconds"].as_f64(),
        }
    }
}
