//! «Поиск по моим файлам»: indexes a folder (txt/md/docx/pdf via textx) into ~800-char chunks with
//! 100-char overlap and embeddings. Embedding service, in order: a custom URL, nodes with the «Поиск» role
//! (nodesvc "embeddings"; PC port 50160 = first USB phone), else a PC llama-server on 127.0.0.1:50070 with
//! nomic-embed-text-v1.5 (the same Q8_0 file the «Поиск» role sends to nodes, when it is already on the PC, so node and PC
//! vectors are interchangeable). 0.4: a node that stops answering mid-index / mid-search is skipped and the work
//! continues on the next node or the PC.
//! «Файлы телефонов» (opt-in, `phones`): folders the user picked in Argus Node («Папки для Argus», Files.kt) are read
//! through the node's read-only file server (nodesvc "files", phone port 50064, `Authorization: Bearer <node token>`):
//! GET /files/roots, /files/list (walked recursively), /files/get; txt/md/docx/pdf/html go into the same index under
//! keys `phone://<device>/<folder>/<path>`. A phone that is not connected keeps its already indexed files.
//! Index: argus-rag.json next to the settings (vectors as base64 little-endian f32, file mtimes to skip
//! unchanged files, the model name — search is refused when the current service runs another model).
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::{Path, PathBuf}, process::Stdio, sync::{Arc, OnceLock}, time::Duration};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::Mutex;

const PHONE_URL: &str = "http://127.0.0.1:50160";
const PC_PORT: u16 = 50070;
const PC_MODEL: &str = "nomic-ai/nomic-embed-text-v1.5-GGUF:Q8_0";
const CHUNK: usize = 800;
const OVERLAP: usize = 100;

#[derive(Serialize, Deserialize, Clone, Default)]
struct Chunk { text: String, v: String }

#[derive(Serialize, Deserialize, Clone, Default)]
struct FileEntry { mtime: u64, chunks: Vec<Chunk>, #[serde(default)] error: Option<String> }

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct Index {
    folder: String,
    model: String,
    #[serde(default)] custom_url: String,
    /// «Файлы телефонов»: also index the folders shared by Argus Node phones
    #[serde(default)] phones: bool,
    files: HashMap<String, FileEntry>,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct RagStatus {
    pub folder: String,
    pub files: usize,
    pub chunks: usize,
    pub model: String,
    pub custom_url: String,
    pub phones: bool,
    /// indexed files that came from phones
    pub phone_files: usize,
    pub indexing: bool,
    pub done: usize,
    pub total: usize,
    pub current: String,
    pub message: String,
    pub errors: Vec<String>,
}

#[derive(Serialize, Clone)]
pub struct Hit { pub source: String, pub text: String, pub score: f32 }

struct Rag { index: Mutex<Option<Index>>, status: Mutex<RagStatus>, pc_server: Mutex<Option<tokio::process::Child>> }
static RAG: OnceLock<Rag> = OnceLock::new();
fn rag() -> &'static Rag { RAG.get_or_init(|| Rag { index: Mutex::new(None), status: Mutex::new(RagStatus::default()), pc_server: Mutex::new(None) }) }

fn index_path(st: &AppState) -> Option<PathBuf> { crate::queue::data_dir(st).map(|d| d.join("argus-rag.json")) }

async fn load(st: &AppState) {
    let r = rag();
    let mut g = r.index.lock().await;
    if g.is_none() {
        *g = Some(index_path(st).and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default());
    }
}

fn save(st: &AppState, idx: &Index) {
    let Some(p) = index_path(st) else { return };
    if let Some(d) = p.parent() { let _ = std::fs::create_dir_all(d); }
    if let Ok(s) = serde_json::to_string(idx) {
        let tmp = p.with_extension("json.tmp");
        if std::fs::write(&tmp, s).is_ok() { let _ = std::fs::rename(&tmp, &p); }
    }
}

// ---------- base64 f32 ----------
const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
fn enc(v: &[f32]) -> String {
    let bytes: Vec<u8> = v.iter().flat_map(|f| f.to_le_bytes()).collect();
    let mut s = String::with_capacity(bytes.len() * 4 / 3 + 4);
    for c in bytes.chunks(3) {
        let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
        s.push(B64[(n >> 18) as usize & 63] as char);
        s.push(B64[(n >> 12) as usize & 63] as char);
        s.push(if c.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        s.push(if c.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    s
}
fn dec(s: &str) -> Vec<f32> {
    let mut bytes = Vec::with_capacity(s.len() * 3 / 4);
    let val = |c: u8| B64.iter().position(|&b| b == c).map(|p| p as u32);
    for q in s.as_bytes().chunks(4) {
        let mut n = 0u32; let mut k: usize = 0;
        for &c in q { if let Some(v) = val(c) { n = n << 6 | v; k += 1; } }
        n <<= 6 * (4 - k);
        let out = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
        bytes.extend_from_slice(&out[..k.saturating_sub(1)]);
    }
    bytes.chunks(4).filter(|c| c.len() == 4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()
}

fn normalize(v: &mut [f32]) {
    let n = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if n > 0.0 { v.iter_mut().for_each(|x| *x /= n); }
}

// ---------- embedding service ----------

async fn health(client: &reqwest::Client, base: &str) -> bool {
    client.get(format!("{base}/health")).timeout(Duration::from_millis(1500)).send().await.map(|r| r.status().is_success()).unwrap_or(false)
}

fn norm_model(id: &str) -> String {
    let l = id.to_lowercase();
    if l.contains("nomic-embed-text-v1.5") || l.contains("nomic-embed-text-v1_5") { "nomic-embed-text-v1.5".into() } else { l }
}

async fn model_name(client: &reqwest::Client, base: &str) -> String {
    let id = async {
        let v: serde_json::Value = client.get(format!("{base}/v1/models")).timeout(Duration::from_secs(5)).send().await.ok()?.json().await.ok()?;
        v.pointer("/data/0/id").and_then(|s| s.as_str()).map(|s| s.to_string())
    }.await;
    id.map(|s| norm_model(&s)).unwrap_or_else(|| "nomic-embed-text-v1.5".into())
}

fn pc_base() -> String { format!("http://127.0.0.1:{PC_PORT}") }

/// Picks the embedding service and returns (base url, model name). `failed` = node bases that stopped answering.
async fn service(st: &AppState, app: Option<&AppHandle>, custom: &str, failed: &[String]) -> Result<(String, String), String> {
    let client = reqwest::Client::new();
    let custom = custom.trim().trim_end_matches('/').to_string();
    if !custom.is_empty() {
        return Ok((custom.clone(), model_name(&client, &custom).await));
    }
    let mut phones = crate::nodesvc::ready_bases("embeddings");
    phones.push(PHONE_URL.into());
    for b in crate::route::embed_bases("", &phones, failed) { if health(&client, &b).await { return Ok((b.clone(), model_name(&client, &b).await)); } }
    let pc = pc_base();
    if health(&client, &pc).await { return Ok((pc.clone(), model_name(&client, &pc).await)); }
    // start our own small embedding server on the PC CPU
    {
        let r = rag();
        let mut g = r.pc_server.lock().await;
        let alive = match g.as_mut() { Some(c) => matches!(c.try_wait(), Ok(None)), None => false };
        if !alive {
            if !st.llama_bin.exists() { return Err("Не найден llama-server для сервиса поиска; укажите адрес сервиса вручную".into()); }
            let mut c = crate::adb::hidden_command(&st.llama_bin);
            crate::llama::lib_path_env(&mut c, &st.llama_bin);
            let cache = crate::llama::model_cache_dir();
            let _ = std::fs::create_dir_all(&cache);
            c.env("HF_HOME", &cache).env("HF_HUB_CACHE", cache.join("hub")).env("LLAMA_CACHE", &cache);
            // the «Поиск» role's model file (roles_extra.rs) when it is on the PC: no second download
            let local = crate::helper::helpers_dir().join(crate::roles_extra::SEARCH_FILE);
            if std::fs::metadata(&local).map(|m| m.len() > 0).unwrap_or(false) { c.arg("-m").arg(&local); } else { c.args(["-hf", PC_MODEL]); }
            c.args(["--embeddings", "--pooling", "mean", "-ngl", "0", "--host", "127.0.0.1", "--port", &PC_PORT.to_string(), "-c", "2048", "-b", "2048", "-ub", "2048"]);
            c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
            *g = Some(c.spawn().map_err(|e| format!("не удалось запустить сервис поиска: {e}"))?);
        }
    }
    if let Some(a) = app { set_msg(a, "Запускаю сервис поиска на ПК (первый раз скачивается модель ~140 МБ)…").await; }
    for _ in 0..600 {
        if health(&client, &pc).await { return Ok((pc, "nomic-embed-text-v1.5".into())); }
        {
            let mut g = rag().pc_server.lock().await;
            if let Some(c) = g.as_mut() { if !matches!(c.try_wait(), Ok(None)) { *g = None; return Err("Сервис поиска на ПК завершился при запуске".into()); } }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    Err("Сервис поиска на ПК не запустился за 10 минут".into())
}

async fn embed(client: &reqwest::Client, base: &str, texts: &[String]) -> Result<Vec<Vec<f32>>, String> {
    let r = client.post(format!("{base}/v1/embeddings")).json(&serde_json::json!({"input": texts, "model": "embed"}))
        .timeout(Duration::from_secs(300)).send().await;
    if let Ok(r) = r {
        if r.status().is_success() {
            if let Ok(v) = r.json::<serde_json::Value>().await {
                if let Some(arr) = v.get("data").and_then(|d| d.as_array()) {
                    let mut out: Vec<(usize, Vec<f32>)> = arr.iter().enumerate().filter_map(|(i, e)| {
                        let idx = e.get("index").and_then(|x| x.as_u64()).map(|x| x as usize).unwrap_or(i);
                        let vec: Vec<f32> = e.get("embedding")?.as_array()?.iter().filter_map(|x| x.as_f64()).map(|x| x as f32).collect();
                        Some((idx, vec))
                    }).collect();
                    out.sort_by_key(|x| x.0);
                    if out.len() == texts.len() { return Ok(out.into_iter().map(|x| x.1).collect()); }
                }
            }
        }
    }
    // fallback: llama.cpp native /embedding, one text at a time
    let mut res = Vec::new();
    for t in texts {
        let v: serde_json::Value = client.post(format!("{base}/embedding")).json(&serde_json::json!({"content": t}))
            .timeout(Duration::from_secs(300)).send().await.map_err(|e| format!("сервис поиска не отвечает: {e}"))?
            .json().await.map_err(|e| format!("непонятный ответ сервиса поиска: {e}"))?;
        let e = if v.is_array() { v.pointer("/0/embedding").cloned() } else { v.get("embedding").cloned() }
            .ok_or("сервис поиска не вернул вектор")?;
        let e = if e.get(0).map(|x| x.is_array()).unwrap_or(false) { e[0].clone() } else { e };
        res.push(e.as_array().ok_or("сервис поиска не вернул вектор")?.iter().filter_map(|x| x.as_f64()).map(|x| x as f32).collect());
    }
    Ok(res)
}

async fn set_msg(app: &AppHandle, m: &str) {
    let s = { let mut g = rag().status.lock().await; g.message = m.to_string(); g.clone() };
    let _ = app.emit("rag-progress", s);
}

fn mtime(p: &Path) -> u64 {
    std::fs::metadata(p).and_then(|m| m.modified()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs()).unwrap_or(0)
}

async fn status_now() -> RagStatus {
    let r = rag();
    let mut s = r.status.lock().await.clone();
    if let Some(idx) = r.index.lock().await.as_ref() {
        s.folder = idx.folder.clone();
        s.model = idx.model.clone();
        s.custom_url = idx.custom_url.clone();
        s.phones = idx.phones;
        s.phone_files = idx.files.iter().filter(|(k, f)| k.starts_with(PHONE_KEY) && !f.chunks.is_empty()).count();
        s.files = idx.files.values().filter(|f| !f.chunks.is_empty()).count();
        s.chunks = idx.files.values().map(|f| f.chunks.len()).sum();
    }
    s
}

#[tauri::command]
pub async fn rag_status(state: State<'_, Arc<AppState>>) -> Result<RagStatus, String> {
    load(&state).await;
    Ok(status_now().await)
}

/// Starts indexing in the background; progress comes as `rag-progress` events.
#[tauri::command]
pub async fn rag_index(app: AppHandle, state: State<'_, Arc<AppState>>, folder: String, url: Option<String>, phones: Option<bool>) -> Result<RagStatus, String> {
    load(&state).await;
    let folder = folder.trim().to_string();
    // absent = keep the saved choice (older UI)
    let phones = match phones { Some(p) => p, None => rag().index.lock().await.as_ref().map(|i| i.phones).unwrap_or(false) };
    if folder.is_empty() && !phones { return Err("Укажите папку или включите «Файлы телефонов»".into()); }
    if !folder.is_empty() && !Path::new(&folder).is_dir() { return Err("Папка не найдена".into()); }
    {
        let mut s = rag().status.lock().await;
        if s.indexing { return Err("Индексация уже идёт".into()); }
        *s = RagStatus { indexing: true, message: "Готовлюсь…".into(), ..Default::default() };
    }
    let st = state.inner().clone();
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let res = run_index(&app2, &st, folder, url.unwrap_or_default(), phones).await;
        if let Some(idx) = rag().index.lock().await.as_ref() { save(&st, idx); }
        {
            let mut g = rag().status.lock().await;
            g.indexing = false;
            g.current.clear();
            g.message = match res { Ok(m) => m, Err(e) => e };
        }
        let _ = app2.emit("rag-progress", status_now().await);
    });
    Ok(status_now().await)
}

/// The node at `base` failed: next node or the PC, which must run the same model as the index.
async fn failover(st: &AppState, app: Option<&AppHandle>, url: &str, base: &str, model: &str, failed: &mut Vec<String>, err: String) -> Result<String, String> {
    if !url.trim().is_empty() || base == pc_base() || failed.len() >= 4 { return Err(err); }
    log::warn!("rag: {base} failed ({err}), switching");
    failed.push(base.to_string());
    if let Some(a) = app { set_msg(a, "Нода «Поиск» не отвечает — продолжаю на другой ноде или на ПК…").await; }
    let (b, m) = service(st, app, url, failed).await?;
    if m != model { return Err(format!("{err} (запасной сервис поиска работает с другой моделью «{m}»)")); }
    Ok(b)
}

/// One file to index: on this PC or on a phone (read over its file server).
enum Item { Local(PathBuf), Phone(PhoneFile) }

#[derive(Clone)]
struct PhoneFile { key: String, base: String, token: String, root: String, path: String, mtime: u64, size: u64 }

impl Item {
    fn key(&self) -> String { match self { Item::Local(p) => p.to_string_lossy().to_string(), Item::Phone(f) => f.key.clone() } }
    fn name(&self) -> String {
        match self {
            Item::Local(p) => p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default(),
            Item::Phone(f) => format!("📱 {}", f.path.rsplit('/').next().unwrap_or(&f.path)),
        }
    }
}

async fn run_index(app: &AppHandle, st: &Arc<AppState>, folder: String, url: String, phones: bool) -> Result<String, String> {
    let mut failed: Vec<String> = Vec::new();
    let (mut base, model) = service(st, Some(app), &url, &failed).await?;
    let client = reqwest::Client::new();
    let mut items: Vec<Item> = if folder.is_empty() { vec![] }
        else { crate::textx::list_files(Path::new(&folder), true).into_iter().map(Item::Local).collect() };
    let mut errors = Vec::new();
    // phones whose listing worked: only their files are re-synced; an absent phone keeps its indexed files
    let mut listed_devices: Vec<String> = Vec::new();
    if phones {
        set_msg(app, "Смотрю папки на телефонах…").await;
        let (files, listed, errs) = phone_files(st).await;
        items.extend(files.into_iter().map(Item::Phone));
        listed_devices = listed; errors.extend(errs);
    }
    let have_phone_index = rag().index.lock().await.as_ref().map(|i| i.files.keys().any(|k| k.starts_with(PHONE_KEY))).unwrap_or(false);
    if items.is_empty() && !(phones && have_phone_index) {
        return Err(if phones && folder.is_empty() {
            if errors.is_empty() { "На телефонах нет файлов .txt, .md, .docx, .pdf или .html (Argus Node → «Папки для Argus»)".into() } else { errors.join("; ") }
        } else { "В папке нет файлов .txt, .md, .docx или .pdf".into() });
    }
    // a different folder or model ⇒ start over (phone files stay when only the PC folder changed)
    {
        let mut g = rag().index.lock().await;
        let idx = g.get_or_insert_with(Index::default);
        if idx.model != model {
            *idx = Index { folder: folder.clone(), model: model.clone(), custom_url: url.trim().to_string(), phones, files: HashMap::new() };
        } else if idx.folder != folder {
            idx.files.retain(|k, _| k.starts_with(PHONE_KEY));
            idx.folder = folder.clone();
        }
        idx.custom_url = url.trim().to_string();
        idx.phones = phones;
        let keep: std::collections::HashSet<String> = items.iter().map(|f| f.key()).collect();
        idx.files.retain(|k, _| {
            if !k.starts_with(PHONE_KEY) { return keep.contains(k); }
            if !phones { return false; }
            let dev = k[PHONE_KEY.len()..].split('/').next().unwrap_or("");
            !listed_devices.iter().any(|d| d == dev) || keep.contains(k)
        });
    }
    let total = items.len();
    let mut fresh = 0;
    for (i, item) in items.iter().enumerate() {
        let key = item.key();
        let mt = match item { Item::Local(f) => mtime(f), Item::Phone(f) => f.mtime };
        {
            let mut s = rag().status.lock().await;
            s.done = i; s.total = total; s.current = item.name();
            s.message = format!("Индексирую {} из {total}", i + 1);
        }
        let _ = app.emit("rag-progress", status_now().await);
        if rag().index.lock().await.as_ref().and_then(|x| x.files.get(&key)).map(|e| e.mtime == mt).unwrap_or(false) { continue; }
        let text = match item {
            Item::Local(f) => crate::textx::extract(f),
            Item::Phone(f) => phone_text(&client, f).await,
        };
        let shown = match item { Item::Local(f) => f.display().to_string(), Item::Phone(f) => f.key.clone() };
        let entry = match text {
            Err(e) => { errors.push(format!("{shown}: {e}")); FileEntry { mtime: mt, chunks: vec![], error: Some(e) } }
            Ok(text) => {
                let pieces = crate::textx::chunk(&text, CHUNK, OVERLAP);
                let mut chunks = Vec::new();
                for batch in pieces.chunks(16) {
                    let inputs: Vec<String> = batch.iter().map(|t| format!("search_document: {t}")).collect();
                    let vecs = loop {
                        let r = embed(&client, &base, &inputs).await;
                        match r {
                            Ok(v) => break v,
                            Err(e) => { let next = failover(st, Some(app), &url, &base, &model, &mut failed, e).await?; base = next; }
                        }
                    };
                    for (t, mut v) in batch.iter().zip(vecs) { normalize(&mut v); chunks.push(Chunk { text: t.clone(), v: enc(&v) }); }
                }
                fresh += 1;
                FileEntry { mtime: mt, chunks, error: None }
            }
        };
        let mut g = rag().index.lock().await;
        if let Some(idx) = g.as_mut() { idx.files.insert(key, entry); if fresh % 10 == 0 { save(st, idx); } }
    }
    if let Some(idx) = rag().index.lock().await.as_ref() { save(st, idx); }
    rag().status.lock().await.errors = errors.clone();
    rag().status.lock().await.done = total;
    Ok(if errors.is_empty() { format!("Готово: {total} файл(ов), новых или изменённых {fresh}") }
       else { format!("Готово: {total} файл(ов), не прочитано {}", errors.len()) })
}

// ---------- «Файлы телефонов» ----------

const PHONE_KEY: &str = "phone://";
const PHONE_MAX_FILES: usize = 5000;
const PHONE_MAX_BYTES: u64 = 64 << 20;
const PHONE_MAX_DEPTH: usize = 12;

fn phone_client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().connect_timeout(Duration::from_secs(3)).build().unwrap_or_default()
}

fn qenc(s: &str) -> String {
    s.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
        _ => format!("%{b:02X}"),
    }).collect()
}

async fn phone_json(c: &reqwest::Client, base: &str, token: &str, path_q: &str) -> Result<serde_json::Value, String> {
    let r = c.get(format!("{base}{path_q}")).bearer_auth(token).timeout(Duration::from_secs(30)).send().await
        .map_err(|e| format!("телефон не отвечает: {e}"))?;
    match r.status().as_u16() {
        200 => r.json().await.map_err(|e| format!("непонятный ответ телефона: {e}")),
        401 => Err("телефон не принял ключ — сопрягите его по PIN заново".into()),
        403 => Err("на телефоне отозван доступ к папке — добавьте её снова в «Папки для Argus»".into()),
        c => Err(format!("телефон ответил HTTP {c}")),
    }
}

fn supported_phone(name: &str) -> bool {
    let low = name.to_lowercase();
    low.rsplit_once('.').map(|(_, e)| crate::textx::PHONE_EXTS.contains(&e)).unwrap_or(false)
}

/// All supported files on all ready phones. Returns (files, devices listed fully, errors).
async fn phone_files(st: &Arc<AppState>) -> (Vec<PhoneFile>, Vec<String>, Vec<String>) {
    let c = phone_client();
    let mut out = Vec::new(); let mut listed = Vec::new(); let mut errors = Vec::new();
    let svcs = crate::nodesvc::ready_services("files");
    let mut seen_dev = std::collections::HashSet::new();
    for svc in svcs {
        if !seen_dev.insert(svc.device.clone()) { continue; }   // USB + Wi-Fi of the same phone: first (USB) wins
        let Some(token) = crate::nodesvc::files_token(st, &svc).await else {
            errors.push(format!("{}: нет ключа ноды — добавьте телефон по PIN (защищённый режим) или подключите по USB", svc.device));
            continue;
        };
        let roots = match phone_json(&c, &svc.base, &token, "/files/roots").await {
            Ok(v) => v, Err(e) => { errors.push(format!("{}: {e}", svc.device)); continue; }
        };
        let mut complete = true;
        for r in roots["roots"].as_array().cloned().unwrap_or_default() {
            let (Some(id), name) = (r["id"].as_str(), r["name"].as_str().unwrap_or("папка")) else { continue };
            if r["ok"].as_bool() == Some(false) { errors.push(format!("{}/{name}: на телефоне отозван доступ к папке", svc.device)); complete = false; continue; }
            // iterative walk: (relative path, depth)
            let mut stack: Vec<(String, usize)> = vec![(String::new(), 0)];
            while let Some((dir, depth)) = stack.pop() {
                if out.len() >= PHONE_MAX_FILES { complete = false; break; }
                let q = format!("/files/list?root={}&path={}", qenc(id), qenc(&dir));
                let v = match phone_json(&c, &svc.base, &token, &q).await {
                    Ok(v) => v, Err(e) => { errors.push(format!("{}/{name}/{dir}: {e}", svc.device)); complete = false; continue; }
                };
                for e in v["entries"].as_array().cloned().unwrap_or_default() {
                    let Some(n) = e["name"].as_str() else { continue };
                    if n.starts_with('.') || n.contains('/') { continue; }
                    let rel = if dir.is_empty() { n.to_string() } else { format!("{dir}/{n}") };
                    if e["dir"].as_bool().unwrap_or(false) {
                        if depth < PHONE_MAX_DEPTH { stack.push((rel, depth + 1)); }
                        continue;
                    }
                    if !supported_phone(n) { continue; }
                    let size = e["size"].as_i64().unwrap_or(-1);
                    if size > PHONE_MAX_BYTES as i64 { errors.push(format!("{}/{name}/{rel}: больше {} МБ — пропущен", svc.device, PHONE_MAX_BYTES >> 20)); continue; }
                    out.push(PhoneFile {
                        key: format!("{PHONE_KEY}{}/{name}/{rel}", svc.device), base: svc.base.clone(), token: token.clone(),
                        root: id.to_string(), path: rel, mtime: e["mtime"].as_u64().unwrap_or(0), size: size.max(0) as u64,
                    });
                }
            }
        }
        if complete { listed.push(svc.device.clone()); }
    }
    out.sort_by(|a, b| a.key.cmp(&b.key));
    (out, listed, errors)
}

async fn phone_text(_c: &reqwest::Client, f: &PhoneFile) -> Result<String, String> {
    let c = phone_client();
    let url = format!("{}/files/get?root={}&path={}", f.base, qenc(&f.root), qenc(&f.path));
    let secs = 60 + f.size / (1 << 20) * 5;
    let r = c.get(url).bearer_auth(&f.token).timeout(Duration::from_secs(secs)).send().await.map_err(|e| format!("телефон не отвечает: {e}"))?;
    if !r.status().is_success() { return Err(format!("телефон ответил HTTP {}", r.status().as_u16())); }
    let bytes = r.bytes().await.map_err(|e| format!("загрузка с телефона оборвалась: {e}"))?;
    if bytes.len() as u64 > PHONE_MAX_BYTES { return Err("файл слишком большой".into()); }
    let ext = f.path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    crate::textx::extract_bytes(&ext, &bytes)
}

#[tauri::command]
pub async fn rag_search(state: State<'_, Arc<AppState>>, query: String, k: Option<usize>) -> Result<Vec<Hit>, String> {
    load(&state).await;
    let (model, custom, empty) = {
        let g = rag().index.lock().await;
        let idx = g.as_ref().ok_or("Индекса пока нет")?;
        (idx.model.clone(), idx.custom_url.clone(), idx.files.values().all(|f| f.chunks.is_empty()))
    };
    if empty { return Err("Индекс пуст — сначала проиндексируйте папку во вкладке «Знания»".into()); }
    let mut failed: Vec<String> = Vec::new();
    let (mut base, cur) = service(&state, None, &custom, &failed).await?;
    if cur != model {
        return Err(format!("Индекс построен моделью «{model}», а сейчас сервис поиска работает с «{cur}». Переиндексируйте папку."));
    }
    let client = reqwest::Client::new();
    let input = [format!("search_query: {}", query.trim())];
    let mut q = loop {
        let r = embed(&client, &base, &input).await;
        match r {
            Ok(v) => break v,
            Err(e) => { let next = failover(&state, None, &custom, &base, &model, &mut failed, e).await?; base = next; }
        }
    }.pop().ok_or("пустой ответ")?;
    normalize(&mut q);
    let k = k.unwrap_or(5).clamp(1, 20);
    let g = rag().index.lock().await;
    let idx = g.as_ref().ok_or("Индекса пока нет")?;
    let mut hits: Vec<Hit> = Vec::new();
    for (src, f) in idx.files.iter() {
        for c in &f.chunks {
            let v = dec(&c.v);
            if v.len() != q.len() { continue; }
            let score: f32 = v.iter().zip(&q).map(|(a, b)| a * b).sum();
            hits.push(Hit { source: src.clone(), text: c.text.clone(), score });
        }
    }
    hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    hits.truncate(k);
    Ok(hits)
}

/// App exit: stop the PC embedding server we started.
pub fn shutdown() {
    if let Some(r) = RAG.get() {
        if let Ok(mut g) = r.pc_server.try_lock() { if let Some(c) = g.as_mut() { let _ = c.start_kill(); } }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn b64_roundtrip() {
        assert!(supported_phone("Notes.MD") && supported_phone("a.b.pdf") && supported_phone("x.html"));
        assert!(!supported_phone("photo.jpg") && !supported_phone("README"));
        assert_eq!(qenc("Docs/Мой файл.txt"), "Docs%2F%D0%9C%D0%BE%D0%B9%20%D1%84%D0%B0%D0%B9%D0%BB.txt");
        for n in [1usize, 2, 3, 7, 768] {
            let v: Vec<f32> = (0..n).map(|i| i as f32 * 0.5 - 3.0).collect();
            assert_eq!(dec(&enc(&v)), v);
        }
    }
}
