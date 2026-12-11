use agrobridge_core::{Accent, InquiryField, InquiryStatus, Polarity};
use rust_xlsxwriter::Workbook;
use serde::{Deserialize, Serialize};
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

use crate::storage::Storage;

const CATEGORY: &str = "call";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallRecord {
    pub id: String,
    pub customer: String,
    pub source: String,
    pub began_at: String,
    pub ended_at: String,
    pub accent: Accent,
    pub vocabulary: String,
    pub lines: Vec<Line>,
    pub inquiry: Vec<Entry>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Line {
    sequence: u64,
    revision: u32,
    start_sample: Option<u64>,
    end_sample: Option<u64>,
    text: String,
    english: String,
    gap: bool,
    final_text: bool,
    #[serde(default)]
    fields: Vec<InquiryField>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    inquiry_status: Option<InquiryStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    caption_review: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    sequence: u64,
    field: InquiryField,
    status: String,
}

fn valid(record: &CallRecord) -> bool {
    !record.id.is_empty()
        && record.id.len() <= 80
        && record
            .id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        && !record.ended_at.is_empty()
        && !record.lines.is_empty()
}

#[tauri::command]
pub async fn save_call(app: AppHandle, record: CallRecord) -> Result<(), String> {
    if !valid(&record) {
        return Err("结束通话并生成字幕后才能保存纪要。".into());
    }
    worker(move || {
        Storage::open(&app, true)?
            .ok_or("无法初始化本机资料库。".into())
            .and_then(|db| db.put(CATEGORY, &record.id, &record))
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallSummary {
    id: String,
    customer: String,
    began_at: String,
    preview: String,
    line_count: usize,
}

#[tauri::command]
pub async fn search_calls(app: AppHandle, term: String) -> Result<Vec<CallSummary>, String> {
    worker(move || {
        let Some(db) = Storage::open(&app, false)? else {
            return Ok(Vec::new());
        };
        let mut calls = db.list::<CallRecord>(CATEGORY)?;
        calls.sort_by(|a, b| b.began_at.cmp(&a.began_at));
        let query = term.trim().to_lowercase();
        Ok(calls
            .into_iter()
            .filter_map(|call| {
                let matches = |text: &str| text.to_lowercase().contains(&query);
                let matching_line = call
                    .lines
                    .iter()
                    .find(|line| matches(&line.text) || matches(&line.english));
                if !query.is_empty()
                    && !matches(&call.customer)
                    && matching_line.is_none()
                    && !call
                        .inquiry
                        .iter()
                        .any(|entry| matches(&entry.field.product) || matches(&entry.field.value))
                {
                    return None;
                }
                let preview = matching_line
                    .or(call.lines.first())
                    .map_or(String::new(), |line| line.text.chars().take(100).collect());
                Some(CallSummary {
                    id: call.id,
                    customer: call.customer,
                    began_at: call.began_at,
                    preview,
                    line_count: call.lines.len(),
                })
            })
            .take(100)
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn get_call(app: AppHandle, id: String) -> Result<Option<CallRecord>, String> {
    worker(move || {
        let Some(db) = Storage::open(&app, false)? else {
            return Ok(None);
        };
        db.get(CATEGORY, &id)
    })
    .await
}

#[tauri::command]
pub async fn clear_calls(app: AppHandle) -> Result<(), String> {
    worker(move || {
        if let Some(db) = Storage::open(&app, false)? {
            db.clear(CATEGORY)?;
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn export_call(app: AppHandle, record: CallRecord) -> Result<bool, String> {
    if !valid(&record) {
        return Err("结束通话并生成字幕后才能导出台账。".into());
    }
    worker(move || {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("Excel 工作簿", &["xlsx"])
            .set_file_name("AgroBridge-通话台账.xlsx")
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = file.into_path().map_err(|_| "无法读取导出路径。")?;
        let mut workbook = Workbook::new();
        add_sheets(&mut workbook, &record).map_err(|_| "无法生成 Excel 台账。")?;
        workbook.save(path).map_err(|_| "无法写入 Excel 台账。")?;
        Ok(true)
    })
    .await
}

fn add_sheets(
    workbook: &mut Workbook,
    record: &CallRecord,
) -> Result<(), rust_xlsxwriter::XlsxError> {
    let labels = rust_xlsxwriter::Format::new()
        .set_bold()
        .set_background_color("#D3EEDF");
    let inquiry = workbook.add_worksheet();
    inquiry.set_name("询盘字段")?;
    inquiry.set_freeze_panes(1, 0)?;
    inquiry.set_column_range_width(0, 8, 22)?;
    inquiry.write_row_with_format(
        0,
        0u16,
        [
            "成分或产品",
            "字段",
            "原词",
            "规范值",
            "单位",
            "状态",
            "来源片段",
            "英文证据",
            "语义限定",
        ],
        &labels,
    )?;
    for (index, entry) in record.inquiry.iter().enumerate() {
        let row = index as u32 + 1;
        inquiry.write_string(row, 0, &entry.field.product)?;
        inquiry.write_string(row, 1, kind_label(entry.field.kind))?;
        inquiry.write_string(row, 2, &entry.field.raw)?;
        inquiry.write_string(row, 3, &entry.field.value)?;
        inquiry.write_string(row, 4, &entry.field.unit)?;
        inquiry.write_string(
            row,
            5,
            if entry.field.source.is_none() {
                "旧记录 · 待复核"
            } else {
                &entry.status
            },
        )?;
        inquiry.write_number(row, 6, entry.sequence as f64)?;
        inquiry.write_string(row, 7, &entry.field.evidence)?;
        let mut scope = Vec::new();
        match entry.field.polarity {
            Polarity::Affirmative => {}
            Polarity::Negative => scope.push("否定"),
            Polarity::Ambiguous => scope.push("语义待确认"),
        }
        if entry.field.question {
            scope.push("问句");
        }
        if entry.field.conditional {
            scope.push("条件");
        }
        if entry.field.correction {
            scope.push("更正");
        }
        inquiry.write_string(row, 8, scope.join("、"))?;
    }
    let lines = workbook.add_worksheet();
    lines.set_name("字幕与通话")?;
    lines.set_freeze_panes(4, 0)?;
    lines.set_column_range_width(0, 3, 20)?;
    lines.set_column_range_width(4, 5, 48)?;
    lines.write_row_with_format(0, 0, ["客户", "开始", "结束", "音源", "词表"], &labels)?;
    lines.write_row(
        1,
        0,
        [
            &record.customer,
            &record.began_at,
            &record.ended_at,
            &record.source,
            &record.vocabulary,
        ],
    )?;
    lines.write_row_with_format(
        3,
        0,
        ["片段", "开始秒", "结束秒", "状态", "中文", "英文核对"],
        &labels,
    )?;
    for (index, line) in record.lines.iter().enumerate() {
        let row = index as u32 + 4;
        lines.write_number(row, 0, line.sequence as f64)?;
        if let Some(sample) = line.start_sample {
            lines.write_number(row, 1, sample as f64 / 24000.0)?;
        }
        if let Some(sample) = line.end_sample {
            lines.write_number(row, 2, sample as f64 / 24000.0)?;
        }
        lines.write_string(
            row,
            3,
            if line.gap {
                "此段未译"
            } else {
                line.caption_review
                    .as_deref()
                    .filter(|state| !state.is_empty())
                    .unwrap_or("已定稿")
            },
        )?;
        lines.write_string(row, 4, &line.text)?;
        lines.write_string(row, 5, &line.english)?;
    }
    Ok(())
}

fn kind_label(kind: agrobridge_core::FieldKind) -> &'static str {
    use agrobridge_core::FieldKind::*;
    match kind {
        Product => "品名",
        Ingredient => "成分",
        Concentration => "含量",
        Formulation => "剂型",
        Quantity => "数量",
        Packaging => "包装",
        Price => "价格",
        TradeTerm => "条款",
        Port => "港口",
        Document => "单证",
        SampleRequest => "样品需求",
    }
}

async fn worker<T: Send + 'static>(
    job: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(job)
        .await
        .map_err(|_| "本机资料任务意外结束。".to_string())?
}
