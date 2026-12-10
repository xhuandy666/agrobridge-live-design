use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Cursor;
use std::sync::Mutex;

use agrobridge_core::{Accent, Term};
use calamine::{Reader, open_workbook_auto_from_rs};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

use crate::storage::{Dictionary, Storage, read_file};

const COMPANY: &str = "companyDictionary";
const CUSTOMER: &str = "customerDictionary";
const MAX_ROWS: usize = 15_000;

#[derive(Default)]
pub struct Pending(Mutex<Option<Import>>);

struct Import {
    dictionary: Dictionary,
    customer: String,
    base_version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    version: String,
    file: String,
    valid: usize,
    added: usize,
    duplicates: usize,
    ambiguous: Vec<String>,
    errors: Vec<String>,
    customer: String,
}

fn scope(customer: &str) -> (&'static str, String) {
    if customer.trim().is_empty() {
        (COMPANY, "company".into())
    } else {
        (
            CUSTOMER,
            format!(
                "{:x}",
                Sha256::digest(customer.trim().to_lowercase().as_bytes())
            ),
        )
    }
}

fn stored(store: Option<&Storage>, customer: &str) -> Result<Option<Dictionary>, String> {
    let (category, id) = scope(customer);
    store
        .map(|db| db.get(category, &id))
        .transpose()
        .map(Option::flatten)
}

pub fn settings(
    app: &AppHandle,
    accent: Accent,
    customer: &str,
) -> Result<agrobridge_core::PilotSettings, String> {
    let store = Storage::open(app, false)?;
    let company = stored(store.as_ref(), "")?;
    let specific = if customer.trim().is_empty() {
        None
    } else {
        stored(store.as_ref(), customer)?
    };
    agrobridge_core::prepare_vocabulary();
    let mut version = vec![agrobridge_core::BUILTIN_VERSION.to_owned()];
    let mut names = HashSet::new();
    let mut terms = Vec::new();
    for list in [specific, company].into_iter().flatten() {
        version.push(list.version);
        for term in list.terms {
            if names.insert((
                term.product_en.to_lowercase(),
                term.product_zh.clone(),
                term.region.clone(),
            )) {
                terms.push(term);
            }
        }
    }
    Ok(agrobridge_core::PilotSettings {
        accent,
        version: version.join("/"),
        terms,
    })
}

#[tauri::command]
pub async fn preview_dictionary(
    app: AppHandle,
    pending: State<'_, Pending>,
    customer: String,
) -> Result<Option<Preview>, String> {
    let customer = customer.trim().chars().take(96).collect::<String>();
    if let Ok(mut slot) = pending.0.lock() {
        *slot = None;
    }
    let preview_data = tauri::async_runtime::spawn_blocking(move || {
        let Some(file) = app
            .dialog()
            .file()
            .add_filter("Excel 或 CSV", &["xlsx", "xls", "csv"])
            .blocking_pick_file()
        else {
            return Ok(None);
        };
        let file = file
            .into_path()
            .map_err(|_| "无法读取词表路径。".to_string())?;
        let filename = file
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("企业词表")
            .to_owned();
        let data = read_file(&file)?;
        let rows = if file
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("csv"))
        {
            csv::ReaderBuilder::new()
                .has_headers(false)
                .flexible(true)
                .from_reader(data.as_slice())
                .records()
                .take(MAX_ROWS + 2)
                .map(|row| row.map(|cells| cells.iter().map(str::to_owned).collect()))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|_| "CSV 无法读取，请使用 UTF-8 编码。".to_string())?
        } else {
            let mut sheet = open_workbook_auto_from_rs(Cursor::new(data))
                .map_err(|_| "无法打开 Excel 文件。".to_string())?;
            sheet
                .worksheet_range_at(0)
                .ok_or("Excel 文件没有工作表。")?
                .map_err(|_| "无法读取 Excel 首张工作表。".to_string())?
                .rows()
                .take(MAX_ROWS + 2)
                .map(|row| row.iter().map(ToString::to_string).collect())
                .collect()
        };
        let store = Storage::open(&app, false)?;
        let existing = stored(store.as_ref(), &customer)?;
        Ok::<_, String>(Some(parse(rows, filename, customer, existing)?))
    })
    .await
    .map_err(|_| "词表读取任务意外结束。".to_string())??;
    match preview_data {
        None => Ok(None),
        Some((preview, import)) => {
            *pending.0.lock().map_err(|_| "无法保存预览。")? = Some(import);
            Ok(Some(preview))
        }
    }
}

fn parse(
    rows: Vec<Vec<String>>,
    file: String,
    customer: String,
    existing: Option<Dictionary>,
) -> Result<(Preview, Import), String> {
    if rows.len() > MAX_ROWS + 1 {
        return Err("词表超过 15,000 行。".into());
    }
    let mut rows = rows.into_iter();
    let headers: HashMap<_, _> = rows
        .next()
        .ok_or("文件没有词条。")?
        .into_iter()
        .enumerate()
        .map(|(i, cell)| (cell.trim().trim_start_matches('\u{feff}').to_lowercase(), i))
        .collect();
    if !headers.contains_key("product_en") || !headers.contains_key("product_zh") {
        return Err("首行需要 product_en 和 product_zh 两列。".into());
    }
    let prior: HashSet<_> = existing.iter().flat_map(|d| &d.terms).map(key).collect();
    let base_version = existing.map_or_else(String::new, |d| d.version);
    let mut dictionaries = Vec::new();
    let mut seen = HashSet::new();
    let mut lookup = HashMap::<String, BTreeSet<String>>::new();
    let mut errors = Vec::new();
    let mut duplicates = 0;
    let mut added = 0;
    for (index, row) in rows.enumerate() {
        let cell = |header: &str| {
            headers
                .get(header)
                .and_then(|index| row.get(*index))
                .map_or("", |s| s.trim())
        };
        if row.iter().all(|cell| cell.trim().is_empty()) {
            continue;
        }
        let term = Term {
            product_zh: cell("product_zh").into(),
            product_en: cell("product_en").into(),
            formulations: cell("formulations").into(),
            aliases: cell("aliases").into(),
            default_packing: cell("default_packing").into(),
            region: cell("region").into(),
            source: file.clone(),
        };
        if term.product_en.is_empty()
            || term.product_zh.is_empty()
            || [
                term.product_en.as_str(),
                &term.product_zh,
                &term.formulations,
                &term.aliases,
                &term.default_packing,
            ]
            .iter()
            .any(|s| s.chars().count() > 240 || s.chars().any(char::is_control))
            || !matches!(
                term.region.as_str(),
                "" | "general" | "pakistan" | "middleEast"
            )
        {
            errors.push(format!(
                "第 {} 行缺少品名，字段过长、含控制字符或地区值无效。",
                index + 2
            ));
            continue;
        }
        let identity = key(&term);
        if !seen.insert(identity.clone()) {
            duplicates += 1;
            continue;
        }
        if prior.contains(&identity) {
            duplicates += 1;
        } else {
            added += 1;
        }
        for name in std::iter::once(term.product_en.as_str())
            .chain(term.aliases.split([',', ';', '，', '；']))
        {
            let normalized = name.trim().to_lowercase();
            if !normalized.is_empty() {
                lookup
                    .entry(normalized)
                    .or_default()
                    .insert(format!("{} / {}", term.product_en, term.product_zh));
            }
        }
        dictionaries.push(term);
    }
    if dictionaries.is_empty() {
        return Err("文件中没有有效词条。".into());
    }
    let mut ambiguous: Vec<_> = lookup
        .into_iter()
        .filter(|(_, names)| names.len() > 1)
        .map(|(alias, names)| {
            format!(
                "{alias} → {}",
                names.into_iter().collect::<Vec<_>>().join("、")
            )
        })
        .collect();
    ambiguous.sort();
    let encoded = serde_json::to_vec(&dictionaries).map_err(|_| "无法生成词表版本。")?;
    let digest = format!("{:x}", Sha256::digest(&encoded));
    let version = digest[..12].to_owned();
    let preview = Preview {
        version: version.clone(),
        file,
        valid: dictionaries.len(),
        added,
        duplicates,
        ambiguous,
        errors,
        customer: customer.clone(),
    };
    Ok((
        preview,
        Import {
            dictionary: Dictionary {
                version,
                terms: dictionaries,
            },
            customer,
            base_version,
        },
    ))
}

fn key(term: &Term) -> (String, String, String) {
    (
        term.product_en.to_lowercase(),
        term.product_zh.clone(),
        term.region.clone(),
    )
}

#[tauri::command]
pub async fn apply_dictionary(
    app: AppHandle,
    pending: State<'_, Pending>,
    version: String,
) -> Result<(), String> {
    let import = {
        let mut slot = pending
            .0
            .lock()
            .map_err(|_| "无法读取词表预览。".to_string())?;
        if slot
            .as_ref()
            .is_none_or(|entry| entry.dictionary.version != version)
        {
            return Err("词表预览已过期。".into());
        }
        slot.take().ok_or("请先预览词表。")?
    };
    tauri::async_runtime::spawn_blocking(move || {
        let db = Storage::open(&app, true)?.ok_or("无法初始化本机资料库。")?;
        let current = stored(Some(&db), &import.customer)?.map_or_else(String::new, |d| d.version);
        if current != import.base_version {
            return Err("词表已更新，请重新预览后应用。".into());
        }
        let (category, id) = scope(&import.customer);
        db.put(category, &id, &import.dictionary)
    })
    .await
    .map_err(|_| "词表更新任务意外结束。".to_string())?
}
