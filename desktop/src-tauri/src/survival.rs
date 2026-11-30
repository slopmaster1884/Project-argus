//! «Режим выживания» (v2): Argus as an offline knowledge base + local AI.
//!
//! * Manifest `resources/survival-kit.json` (links + licenses only, never the files): models / ZIM / docs.
//!   Levels: «Минимум» = the 4B model + essential ZIM; «Стандарт» = the 8B model + essential + Wikivoyage EN +
//!   Wikipedia RU nopic; «Максимум» = every model (30B-A3B included) + every ZIM (nopic variants; maxi ones with
//!   «с картинками»). Redistributable docs go into every
//!   level; `redistributable:false` docs are «ручная загрузка» (a link to the page, never downloaded by Argus).
//!   `fit_level` picks the biggest level that fits the free space of the kit disk.
//! * Variants: Wikipedia RU/EN and Wikivoyage RU/EN come as two entries of one `group` — `variant` "nopic"
//!   (text only) or "maxi" (with images). They are mutually exclusive: a level takes the nopic one, or the maxi one
//!   when `pictures` («с картинками») is on (applies to every level); «Свой набор» keeps at most one per group.
//! * «Свой набор» (`level: "custom"`): `custom` = ids picked by hand (any model / ZIM / redistributable doc);
//!   status, missing bytes and the downloader follow that list. Old settings (no `custom` / `pictures`) load as before.
//! * Downloader: one item at a time, `<file>.part` + HTTP Range (resume after pause / crash / lost link),
//!   SHA-256 after the last byte (when the manifest has one; a `<file>.sha256` sidecar marks a verified file),
//!   `survival-progress` events, pause/continue.
//! * While the mode is on: `offline()` (updater.rs auto checks, telegram.rs) and `power_save()` (llama.rs threads)
//!   flags; USB phones get a copy of the small model and of the essential ZIM (`adb push` into the node app's
//!   external files dir — `Library` on the node accepts an absolute .zim path); export / import of the whole kit to a
//!   folder (USB stick / SD card) with `kit-index.json` and SHA-256 checks.
use crate::state::{AppState, Transport};
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, path::{Path, PathBuf}, sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex, OnceLock},
          time::{Duration, Instant, SystemTime, UNIX_EPOCH}};
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const BUILTIN_MANIFEST: &str = include_str!("../resources/survival-kit.json");
/// «Стандарт» ZIM besides the essential ones (ids or variant groups)
const STD_ZIM: &[&str] = &["wikivoyage_en", "wikipedia_ru"];
pub const CUSTOM: &str = "custom";
/// free space kept on the disk after the kit (OS, swap, chat sessions)
const RESERVE: u64 = 2 << 30;
/// node app external files dir (writable by `adb shell`, readable by the app without permissions)
const PHONE_DIR: &str = "/storage/emulated/0/Android/data/com.harkcluster.node/files";
const KIT_INDEX: &str = "kit-index.json";
const GIB: f64 = (1u64 << 30) as f64;

// ---------------------------------------------------------------- settings

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SurvivalCfg {
    pub enabled: bool,
    /// "min" | "std" | "max" | "custom" («Свой набор», see `custom`) | "" (= fit_level)
    pub level: String,
    /// «Свой набор»: manifest ids picked by hand (one variant per group at most)
    pub custom: Vec<String>,
    /// «с картинками»: levels take the maxi variant of Wikipedia / Wikivoyage instead of nopic
    pub pictures: bool,
    /// offline while the mode is on: no update checks, no Telegram bot, no background internet
    pub offline: bool,
    /// fewer llama threads
    pub power_save: bool,
    /// small model + essential ZIM on every USB phone
    pub replicate: bool,
    /// «Своя модель»: https URL of a .gguf or a local file path
    pub custom_model: String,
    /// «Свои файлы»: PDFs without a redistribution license (the user's own copies), exported with the kit
    pub own_dir: String,
    /// kit folder ("" = <models>/survival)
    pub kit_dir: String,
    /// the first-time tutorial was shown
    pub tour_done: bool,
}

impl Default for SurvivalCfg {
    fn default() -> Self {
        Self { enabled: false, level: String::new(), custom: vec![], pictures: false, offline: true, power_save: true, replicate: true,
               custom_model: String::new(), own_dir: String::new(), kit_dir: String::new(), tour_done: false }
    }
}

static OFFLINE: AtomicBool = AtomicBool::new(false);
static POWER: AtomicBool = AtomicBool::new(false);
static PAUSE: AtomicBool = AtomicBool::new(false);
static REPL_BUSY: AtomicBool = AtomicBool::new(false);

/// Survival mode is on with «офлайн»: updater.rs / telegram.rs skip every external call.
pub fn offline() -> bool { OFFLINE.load(Ordering::Relaxed) }
/// Survival mode is on with «энергосбережение».
pub fn power_save() -> bool { POWER.load(Ordering::Relaxed) }

fn apply_flags(c: &SurvivalCfg) {
    OFFLINE.store(c.enabled && c.offline, Ordering::Relaxed);
    POWER.store(c.enabled && c.power_save, Ordering::Relaxed);
}

/// llama-server `-t` in power-save mode: half of the planned threads (or of the default), at least 1.
pub fn threads(planned: Option<u32>) -> Option<u32> {
    if !power_save() { return planned; }
    Some((planned.unwrap_or_else(crate::state::cpu_threads) / 2).max(1))
}

fn res_dir() -> &'static Mutex<Option<PathBuf>> { static R: OnceLock<Mutex<Option<PathBuf>>> = OnceLock::new(); R.get_or_init(Default::default) }

/// Called from main before anything else starts (flags must hold before the first update check / Telegram poll).
pub fn init(res: Option<PathBuf>, cfg: &SurvivalCfg) {
    *res_dir().lock().unwrap_or_else(|e| e.into_inner()) = res;
    apply_flags(cfg);
}

// ---------------------------------------------------------------- manifest

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct KitModel {
    pub id: String, pub name: String, pub repo: String, pub file: String, pub url: String,
    pub bytes: Option<u64>, pub sha256: Option<String>, pub license: Option<String>, pub arch: String,
    pub params: String, pub min_ram_gb: Option<f32>, pub tier: String, pub notes: Option<String>,
    pub lang: String, pub about: HashMap<String, String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct KitZim {
    pub id: String, pub name: String, pub lang: String, pub file: String, pub url: String,
    pub bytes: Option<u64>, pub sha256: Option<String>, pub license: Option<String>, pub category: String, pub essential: bool,
    /// variant group ("wikipedia_ru"): its entries are mutually exclusive
    pub group: Option<String>,
    /// "nopic" | "maxi" (inside a group)
    pub variant: Option<String>,
    pub about: HashMap<String, String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct KitDoc {
    pub id: String, pub title: String, pub url: String, pub bytes: Option<u64>, pub sha256: Option<String>,
    pub license: Option<String>, pub redistributable: bool, pub notes: Option<String>,
    pub lang: String, pub about: HashMap<String, String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Manifest { pub version: u32, pub updated: String, pub models: Vec<KitModel>, pub zim: Vec<KitZim>, pub docs: Vec<KitDoc> }

pub fn manifest() -> Manifest {
    let from_res = res_dir().lock().unwrap_or_else(|e| e.into_inner()).as_ref()
        .and_then(|d| std::fs::read_to_string(d.join("survival-kit.json")).ok())
        .and_then(|s| serde_json::from_str::<Manifest>(&s).ok());
    from_res.unwrap_or_else(|| serde_json::from_str(BUILTIN_MANIFEST).unwrap_or_default())
}

/// One file of the kit (manifest entry or «Своя модель»).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub id: String,
    /// "model" | "zim" | "doc" | "custom"
    pub kind: &'static str,
    pub name: String,
    pub url: String,
    /// path inside the kit folder ("models/x.gguf")
    pub rel: String,
    pub bytes: u64,
    pub sha256: Option<String>,
    pub license: Option<String>,
    /// false = «ручная загрузка» (link only)
    pub auto: bool,
    pub tier: String,
    pub essential: bool,
    pub lang: String,
    /// variant group ("" = none) and "nopic" | "maxi"
    pub group: String,
    pub variant: String,
    /// short description: {"ru": …, "en": …}
    pub about: HashMap<String, String>,
}

impl Item {
    /// the slot this item fills: its variant group, or its own id
    pub fn slot(&self) -> &str { if self.group.is_empty() { &self.id } else { &self.group } }
}

fn safe_name(s: &str) -> String {
    let s: String = s.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '_' }).collect();
    s.trim_matches('.').chars().take(150).collect()
}

fn url_file(url: &str) -> String {
    let path = url.split(['?', '#']).next().unwrap_or("");
    let last = path.rsplit('/').next().unwrap_or("");
    // %20 etc. — keep it readable and safe
    safe_name(&last.replace("%20", "_"))
}

pub fn all_items(m: &Manifest, cfg: &SurvivalCfg) -> Vec<Item> {
    let mut v = vec![];
    for x in &m.models {
        v.push(Item { id: x.id.clone(), kind: "model", name: x.name.clone(), url: x.url.clone(), rel: format!("models/{}", safe_name(&x.file)),
                      bytes: x.bytes.unwrap_or(0), sha256: x.sha256.clone(), license: x.license.clone(), auto: !x.url.is_empty(),
                      tier: x.tier.clone(), essential: false, lang: x.lang.clone(), group: String::new(), variant: String::new(), about: x.about.clone() });
    }
    for x in &m.zim {
        v.push(Item { id: x.id.clone(), kind: "zim", name: x.name.clone(), url: x.url.clone(), rel: format!("zim/{}", safe_name(&x.file)),
                      bytes: x.bytes.unwrap_or(0), sha256: x.sha256.clone(), license: x.license.clone(), auto: !x.url.is_empty(),
                      tier: String::new(), essential: x.essential, lang: x.lang.clone(), group: x.group.clone().unwrap_or_default(),
                      variant: x.variant.clone().unwrap_or_default(), about: x.about.clone() });
    }
    for x in &m.docs {
        let mut f = url_file(&x.url);
        if !f.to_lowercase().ends_with(".pdf") { f = format!("{}.pdf", safe_name(&x.id)); }
        v.push(Item { id: x.id.clone(), kind: "doc", name: x.title.clone(), url: x.url.clone(), rel: format!("docs/{f}"),
                      bytes: x.bytes.unwrap_or(0), sha256: x.sha256.clone(), license: x.license.clone(),
                      auto: x.redistributable && !x.url.is_empty(), tier: String::new(), essential: false, lang: x.lang.clone(),
                      group: String::new(), variant: String::new(), about: x.about.clone() });
    }
    let c = cfg.custom_model.trim();
    if c.starts_with("http://") || c.starts_with("https://") {
        let f = url_file(c);
        if f.to_lowercase().ends_with(".gguf") {
            v.push(Item { id: "custom".into(), kind: "custom", name: f.clone(), url: c.into(), rel: format!("models/custom/{f}"),
                          bytes: 0, sha256: None, license: None, auto: true, tier: "custom".into(), essential: false,
                          lang: String::new(), group: String::new(), variant: String::new(), about: HashMap::new() });
        }
    }
    v
}

pub const LEVELS: &[&str] = &["min", "std", "max"];

/// Is this item part of preset `level`? (custom model: always). Inside a variant group the level takes
/// nopic, or maxi with `pictures`.
pub fn in_level(it: &Item, level: &str, pictures: bool) -> bool {
    if !it.variant.is_empty() && (it.variant == "maxi") != pictures { return false; }
    match it.kind {
        "doc" => it.auto,
        "custom" => true,
        "model" => match level { "min" => it.tier == "small", "std" => it.tier == "medium", _ => true },
        "zim" => match level { "min" => it.essential, "std" => it.essential || STD_ZIM.contains(&it.slot()), _ => true },
        _ => false,
    }
}

/// Is this item in the kit for `level` — a preset or «Свой набор» (`cfg.custom`)?
pub fn selected(it: &Item, cfg: &SurvivalCfg, level: &str) -> bool {
    if level == CUSTOM { return it.kind == "custom" || (it.auto && cfg.custom.iter().any(|c| c == &it.id)); }
    in_level(it, level, cfg.pictures)
}

/// Drops unknown / manual-only ids and duplicates; keeps the LAST pick of each variant group.
pub fn normalize_custom(ids: &[String], items: &[Item]) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for id in ids.iter().rev() {
        let Some(it) = items.iter().find(|i| &i.id == id && i.auto && i.kind != "custom") else { continue };
        if out.iter().any(|o| items.iter().any(|j| &j.id == o && j.slot() == it.slot())) { continue; }
        out.push(id.clone());
    }
    out.reverse();
    out
}

/// Biggest level whose missing bytes fit into `free` (minus a reserve); "" = not even «Минимум».
pub fn fit_level(missing_per_level: &[(String, u64)], free: u64) -> String {
    let room = free.saturating_sub(RESERVE);
    for l in ["max", "std", "min"] {
        if let Some((_, miss)) = missing_per_level.iter().find(|(id, _)| id == l) { if *miss <= room { return l.into(); } }
    }
    String::new()
}

// ---------------------------------------------------------------- disk

pub fn kit_dir(cfg: &SurvivalCfg) -> PathBuf {
    if !cfg.kit_dir.trim().is_empty() { return PathBuf::from(cfg.kit_dir.trim()); }
    crate::llama::model_cache_dir().join("survival")
}

/// Free bytes on the disk that holds `p` (the longest matching mount point; the path need not exist yet).
pub fn free_bytes(p: &Path) -> u64 {
    let disks = sysinfo::Disks::new_with_refreshed_list();
    let norm = |s: &Path| { let s = s.to_string_lossy().replace('\\', "/"); if cfg!(windows) { s.to_lowercase() } else { s } };
    let target = norm(p);
    disks.list().iter()
        .filter(|d| { let m = norm(d.mount_point()); !m.is_empty() && target.starts_with(&m) })
        .max_by_key(|d| d.mount_point().as_os_str().len())
        .map(|d| d.available_space()).unwrap_or(0)
}

fn part_of(dest: &Path) -> PathBuf {
    let name = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    dest.with_file_name(format!("{name}.part"))
}
fn sidecar(dest: &Path) -> PathBuf {
    let name = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    dest.with_file_name(format!("{name}.sha256"))
}
fn read_sidecar(dest: &Path) -> Option<String> {
    std::fs::read_to_string(sidecar(dest)).ok().map(|s| s.trim().to_lowercase()).filter(|s| s.len() == 64)
}

/// "ready" (verified) | "unverified" (complete, no sha256 in the manifest) | "partial" | "missing" | "link"
fn item_state(it: &Item, dir: &Path) -> (&'static str, u64) {
    if !it.auto { return ("link", 0); }
    let dest = dir.join(&it.rel);
    if let Ok(m) = std::fs::metadata(&dest) {
        if m.is_file() && (it.bytes == 0 || m.len() == it.bytes) {
            let ok = match (&it.sha256, read_sidecar(&dest)) { (Some(want), Some(have)) => want.to_lowercase() == have, (None, Some(_)) => true, _ => false };
            return (if ok && it.sha256.is_some() { "ready" } else if it.sha256.is_none() { "unverified" } else { "partial" }, m.len());
        }
    }
    match std::fs::metadata(part_of(&dest)) { Ok(m) => ("partial", m.len()), Err(_) => ("missing", 0) }
}
fn complete(state: &str) -> bool { state == "ready" || state == "unverified" }

// ---------------------------------------------------------------- runtime + events

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DlView {
    pub running: bool,
    pub paused: bool,
    /// "download" | "export" | "import" | ""
    pub task: String,
    pub current: Option<String>,
    pub done: u64,
    pub total: u64,
    pub bps: u64,
    pub error: Option<String>,
    /// item id -> last error
    pub errors: HashMap<String, String>,
    /// last export / import result
    pub message: Option<String>,
}
fn rt() -> &'static Mutex<DlView> { static R: OnceLock<Mutex<DlView>> = OnceLock::new(); R.get_or_init(Default::default) }
fn rt_set(f: impl FnOnce(&mut DlView)) { f(&mut rt().lock().unwrap_or_else(|e| e.into_inner())); }
fn rt_get() -> DlView { rt().lock().unwrap_or_else(|e| e.into_inner()).clone() }

fn emit(app: &AppHandle) { let _ = app.emit("survival-progress", rt_get()); }

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PhoneView {
    pub id: String,
    pub name: String,
    /// "usb" | "wifi"
    pub link: String,
    pub free_bytes: Option<u64>,
    pub need_bytes: u64,
    /// "ok" | "copying" | "pending" | "nospace" | "wifi" | "nokit" | "error"
    pub state: String,
    pub detail: String,
    pub copied: u32,
    pub total: u32,
}
fn phones() -> &'static Mutex<HashMap<String, PhoneView>> { static P: OnceLock<Mutex<HashMap<String, PhoneView>>> = OnceLock::new(); P.get_or_init(Default::default) }

fn http() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().connect_timeout(Duration::from_secs(15)).read_timeout(Duration::from_secs(90))
        .user_agent(concat!("Argus-Cluster/", env!("CARGO_PKG_VERSION"), " (survival kit)")).build().unwrap_or_default())
}

// ---------------------------------------------------------------- download

enum Outcome { Done, Paused }

async fn sha256_file(p: &Path) -> Result<String> {
    let p = p.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<String> {
        use std::io::Read;
        let mut f = std::fs::File::open(&p).with_context(|| format!("не открыть {}", p.display()))?;
        let mut h = Sha256::new();
        let mut buf = vec![0u8; 1 << 20];
        loop { let n = f.read(&mut buf)?; if n == 0 { break; } h.update(&buf[..n]); }
        Ok(format!("{:x}", h.finalize()))
    }).await.map_err(|e| anyhow!("{e}"))?
}

/// Downloads one item into `<rel>.part` (resumes with Range), verifies, renames, writes the sidecar.
async fn fetch(app: &AppHandle, it: &Item, dir: &Path, base_done: u64) -> Result<Outcome> {
    let dest = dir.join(&it.rel);
    let part = part_of(&dest);
    if let Some(d) = dest.parent() { tokio::fs::create_dir_all(d).await.with_context(|| format!("папка {}", d.display()))?; }
    let have = tokio::fs::metadata(&part).await.map(|m| m.len()).unwrap_or(0);
    let mut total = it.bytes;
    if !(it.bytes > 0 && have == it.bytes) {
        let mut req = http().get(&it.url);
        if have > 0 { req = req.header(reqwest::header::RANGE, format!("bytes={have}-")); }
        let mut r = req.send().await.with_context(|| format!("нет связи с {}", host_of(&it.url)))?;
        let code = r.status();
        if code == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && have > 0 {
            // the .part already holds the whole file (size unknown in the manifest)
        } else {
            if !code.is_success() { bail!("{} ответил HTTP {code}", host_of(&it.url)); }
            let resumed = code == reqwest::StatusCode::PARTIAL_CONTENT && have > 0;
            let mut done = if resumed { have } else { 0 };
            if total == 0 { total = r.content_length().map(|l| l + done).unwrap_or(0); }
            let mut f = if resumed {
                tokio::fs::OpenOptions::new().append(true).open(&part).await?
            } else {
                tokio::fs::File::create(&part).await.with_context(|| format!("не создать {}", part.display()))?
            };
            let (mut last, mut last_done) = (Instant::now(), done);
            while let Some(chunk) = r.chunk().await.context("загрузка оборвалась — нажмите «Докачать», продолжу с этого места")? {
                f.write_all(&chunk).await.context("запись на диск (место кончилось?)")?;
                done += chunk.len() as u64;
                if last.elapsed() > Duration::from_millis(400) {
                    let bps = ((done - last_done) as f64 / last.elapsed().as_secs_f64()) as u64;
                    last = Instant::now(); last_done = done;
                    rt_set(|v| { v.done = base_done + done; v.bps = bps; });
                    emit(app);
                }
                if PAUSE.load(Ordering::Relaxed) { f.flush().await.ok(); return Ok(Outcome::Paused); }
            }
            f.flush().await?;
            f.sync_all().await.ok();
            drop(f);
            if total > 0 && done < total { bail!("загрузка оборвалась ({done} из {total} байт) — «Докачать» продолжит"); }
        }
    }
    rt_set(|v| { v.current = Some(format!("{} · проверка SHA-256", it.name)); v.bps = 0; });
    emit(app);
    let got = sha256_file(&part).await?;
    if let Some(want) = &it.sha256 {
        if want.to_lowercase() != got {
            let _ = tokio::fs::remove_file(&part).await;
            bail!("SHA-256 не совпал для {} — файл удалён, скачайте заново", it.name);
        }
    }
    tokio::fs::rename(&part, &dest).await.with_context(|| format!("переименовать в {}", dest.display()))?;
    tokio::fs::write(sidecar(&dest), format!("{got}\n")).await.ok();
    Ok(Outcome::Done)
}

fn host_of(url: &str) -> String { url.split("://").nth(1).and_then(|r| r.split('/').next()).unwrap_or(url).to_string() }

fn effective_level(cfg: &SurvivalCfg, items: &[Item], dir: &Path) -> String {
    if LEVELS.contains(&cfg.level.as_str()) || cfg.level == CUSTOM { return cfg.level.clone(); }
    let miss = missing_per_level(items, dir, cfg);
    let f = fit_level(&miss, free_bytes(dir));
    if f.is_empty() { "min".into() } else { f }
}

/// missing bytes of min / std / max / custom
fn missing_per_level(items: &[Item], dir: &Path, cfg: &SurvivalCfg) -> Vec<(String, u64)> {
    LEVELS.iter().chain(std::iter::once(&CUSTOM)).map(|l| {
        let miss = items.iter().filter(|i| selected(i, cfg, l)).map(|i| {
            let (s, have) = item_state(i, dir);
            if complete(s) || s == "link" { 0 } else { i.bytes.saturating_sub(have) }
        }).sum();
        (l.to_string(), miss)
    }).collect()
}

async fn run_download(app: AppHandle, st: Arc<AppState>, level: Option<String>) {
    let cfg = st.settings.lock().await.survival.clone();
    let dir = kit_dir(&cfg);
    let items = all_items(&manifest(), &cfg);
    let level = level.filter(|l| LEVELS.contains(&l.as_str()) || l == CUSTOM).unwrap_or_else(|| effective_level(&cfg, &items, &dir));
    let todo: Vec<Item> = items.into_iter().filter(|i| selected(i, &cfg, &level) && i.auto && !complete(item_state(i, &dir).0)).collect();
    let total: u64 = todo.iter().map(|i| i.bytes).sum();
    let mut base: u64 = todo.iter().map(|i| item_state(i, &dir).1).sum::<u64>().min(total);
    rt_set(|v| { v.running = true; v.paused = false; v.task = "download".into(); v.total = total; v.done = base; v.error = None; v.message = None; });
    emit(&app);
    let mut paused = false;
    for it in &todo {
        if PAUSE.load(Ordering::Relaxed) { paused = true; break; }
        let have = item_state(it, &dir).1;
        base = base.saturating_sub(have);
        rt_set(|v| v.current = Some(it.name.clone()));
        emit(&app);
        match fetch(&app, it, &dir, base).await {
            Ok(Outcome::Done) => { base += it.bytes.max(1); rt_set(|v| { v.errors.remove(&it.id); v.done = base; }); }
            Ok(Outcome::Paused) => { paused = true; break; }
            Err(e) => {
                log::warn!("survival {}: {e:#}", it.id);
                base += item_state(it, &dir).1;
                rt_set(|v| { v.errors.insert(it.id.clone(), format!("{e:#}")); v.error = Some(format!("{}: {e:#}", it.name)); });
            }
        }
        emit(&app);
    }
    rt_set(|v| { v.running = false; v.paused = paused; v.current = None; v.bps = 0; v.task = if paused { "download".into() } else { String::new() }; });
    emit(&app);
    if !paused {
        let errs = rt_get().errors.len();
        crate::cluster::toast(&app, if errs == 0 { "ok" } else { "warn" },
            &if errs == 0 { "Набор выживания скачан и проверен".to_string() } else { format!("Набор скачан не полностью: {errs} файл(ов) с ошибкой — «Докачать» повторит") });
    }
}

// ---------------------------------------------------------------- copy with sha256 (export / import / phones)

async fn copy_hashed(app: &AppHandle, src: &Path, dst: &Path, base: u64) -> Result<String> {
    if let Some(d) = dst.parent() { tokio::fs::create_dir_all(d).await.with_context(|| format!("папка {}", d.display()))?; }
    let tmp = part_of(dst);
    let mut r = tokio::fs::File::open(src).await.with_context(|| format!("не открыть {}", src.display()))?;
    let mut w = tokio::fs::File::create(&tmp).await.with_context(|| format!("не создать {}", tmp.display()))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    let (mut done, mut last) = (0u64, Instant::now());
    loop {
        let n = r.read(&mut buf).await?;
        if n == 0 { break; }
        h.update(&buf[..n]);
        w.write_all(&buf[..n]).await.context("запись (место на носителе кончилось?)")?;
        done += n as u64;
        if last.elapsed() > Duration::from_millis(400) { last = Instant::now(); rt_set(|v| v.done = base + done); emit(app); }
    }
    w.flush().await?;
    w.sync_all().await.ok();
    drop(w);
    tokio::fs::rename(&tmp, dst).await?;
    Ok(format!("{:x}", h.finalize()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexFile { pub rel: String, pub kind: String, pub id: String, pub bytes: u64, pub sha256: String }
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KitIndex { pub version: u32, pub created: u64, pub manifest_version: u32, pub manifest_updated: String, pub files: Vec<IndexFile> }

fn now_secs() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }

/// Every file to export: complete kit items, a local «Своя модель», PDFs from «Свои файлы».
fn export_list(cfg: &SurvivalCfg) -> Vec<(PathBuf, String, &'static str, String, Option<String>)> {
    let dir = kit_dir(cfg);
    let mut v = vec![];
    for it in all_items(&manifest(), cfg) {
        if complete(item_state(&it, &dir).0) {
            let p = dir.join(&it.rel);
            let sha = read_sidecar(&p).or(it.sha256.clone());
            v.push((p, it.rel.clone(), it.kind, it.id.clone(), sha));
        }
    }
    let c = cfg.custom_model.trim();
    if !c.is_empty() && !c.starts_with("http") && Path::new(c).is_file() {
        let f = safe_name(&Path::new(c).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
        v.push((PathBuf::from(c), format!("models/custom/{f}"), "custom", "custom".into(), None));
    }
    for (p, f) in own_files(cfg) { v.push((p, format!("own/{f}"), "own", f.clone(), None)); }
    v
}

fn own_files(cfg: &SurvivalCfg) -> Vec<(PathBuf, String)> {
    let d = cfg.own_dir.trim();
    if d.is_empty() { return vec![]; }
    let Ok(rd) = std::fs::read_dir(d) else { return vec![] };
    let mut v: Vec<(PathBuf, String)> = rd.flatten().map(|e| e.path()).filter(|p| p.is_file())
        .filter(|p| p.extension().map(|e| ["pdf", "epub", "txt", "md", "djvu", "zim"].contains(&e.to_string_lossy().to_lowercase().as_str())).unwrap_or(false))
        .map(|p| { let n = safe_name(&p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()); (p, n) }).collect();
    v.sort_by(|a, b| a.1.cmp(&b.1));
    v
}

async fn run_export(app: AppHandle, st: Arc<AppState>, dest: PathBuf) -> Result<String> {
    let cfg = st.settings.lock().await.survival.clone();
    let list = export_list(&cfg);
    if list.is_empty() { bail!("нечего экспортировать — сначала скачайте набор"); }
    let root = dest.join("argus-kit");
    let total: u64 = list.iter().map(|(p, ..)| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0)).sum();
    let free = free_bytes(&dest);
    if free > 0 && free < total { bail!("на носителе мало места: нужно {:.1} ГБ, свободно {:.1} ГБ", total as f64 / GIB, free as f64 / GIB); }
    rt_set(|v| { v.running = true; v.task = "export".into(); v.total = total; v.done = 0; v.error = None; v.message = None; });
    let m = manifest();
    let mut files = vec![];
    let mut base = 0u64;
    for (src, rel, kind, id, sha) in list {
        let bytes = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
        let dst = root.join(&rel);
        rt_set(|v| v.current = Some(rel.clone()));
        emit(&app);
        // already on the stick with the same size + verified hash: skip
        let same = std::fs::metadata(&dst).map(|m| m.len() == bytes).unwrap_or(false) && sha.is_some() && read_sidecar(&dst) == sha;
        let got = if same { sha.clone().unwrap_or_default() } else { copy_hashed(&app, &src, &dst, base).await? };
        if let Some(want) = &sha { if want.to_lowercase() != got { bail!("SHA-256 не совпал после копирования {rel} — носитель неисправен?"); } }
        tokio::fs::write(sidecar(&dst), format!("{got}\n")).await.ok();
        files.push(IndexFile { rel, kind: kind.into(), id, bytes, sha256: got });
        base += bytes;
        rt_set(|v| v.done = base);
    }
    let idx = KitIndex { version: 1, created: now_secs(), manifest_version: m.version, manifest_updated: m.updated, files };
    tokio::fs::write(root.join(KIT_INDEX), serde_json::to_string_pretty(&idx)?).await?;
    Ok(format!("Экспортировано {} файл(ов) в {}", idx.files.len(), root.display()))
}

fn safe_rel(rel: &str) -> bool {
    !rel.is_empty() && !rel.starts_with('/') && !rel.starts_with('\\') && !rel.contains("..") && !rel.contains(':')
        && rel.split('/').all(|p| !p.is_empty())
}

async fn run_import(app: AppHandle, st: Arc<AppState>, src: PathBuf) -> Result<String> {
    let root = if src.join(KIT_INDEX).is_file() { src.clone() } else { src.join("argus-kit") };
    let idx: KitIndex = serde_json::from_str(&std::fs::read_to_string(root.join(KIT_INDEX))
        .map_err(|_| anyhow!("в {} нет {KIT_INDEX} — это не набор Argus", src.display()))?)?;
    let cfg = st.settings.lock().await.survival.clone();
    let dir = kit_dir(&cfg);
    let total: u64 = idx.files.iter().map(|f| f.bytes).sum();
    rt_set(|v| { v.running = true; v.task = "import".into(); v.total = total; v.done = 0; v.error = None; v.message = None; });
    let (mut base, mut n, mut bad) = (0u64, 0u32, vec![]);
    for f in &idx.files {
        if !safe_rel(&f.rel) { bad.push(f.rel.clone()); continue; }
        // «Свои файлы» go to <kit>/own (the user's folder setting is not touched)
        let dst = dir.join(&f.rel);
        rt_set(|v| v.current = Some(f.rel.clone()));
        emit(&app);
        let ok_here = std::fs::metadata(&dst).map(|m| m.len() == f.bytes).unwrap_or(false) && read_sidecar(&dst).as_deref() == Some(f.sha256.as_str());
        if !ok_here {
            let got = copy_hashed(&app, &root.join(&f.rel), &dst, base).await?;
            if got != f.sha256.to_lowercase() { let _ = tokio::fs::remove_file(&dst).await; bad.push(f.rel.clone()); continue; }
            tokio::fs::write(sidecar(&dst), format!("{got}\n")).await.ok();
        }
        n += 1;
        base += f.bytes;
        rt_set(|v| v.done = base);
    }
    if !bad.is_empty() { bail!("импортировано {n}, не прошли проверку SHA-256: {}", bad.join(", ")); }
    Ok(format!("Импортировано {n} файл(ов) из {}", root.display()))
}

fn spawn_job(app: AppHandle, fut: impl std::future::Future<Output = Result<String>> + Send + 'static) {
    tauri::async_runtime::spawn(async move {
        let r = fut.await;
        match &r {
            Ok(m) => { rt_set(|v| { v.message = Some(m.clone()); v.error = None; }); crate::cluster::toast(&app, "ok", m); }
            Err(e) => { rt_set(|v| v.error = Some(format!("{e:#}"))); crate::cluster::toast(&app, "error", &format!("{e:#}")); }
        }
        rt_set(|v| { v.running = false; v.current = None; v.task.clear(); });
        emit(&app);
    });
}

// ---------------------------------------------------------------- phones (USB): small model + essential ZIM

fn parse_df_avail(out: &str) -> Option<u64> {
    // toybox: "Filesystem 1K-blocks Used Available Use% Mounted on" + one line (may wrap on old devices)
    let line = out.lines().filter(|l| !l.trim().is_empty() && !l.starts_with("Filesystem")).last()?;
    let cols: Vec<&str> = line.split_whitespace().collect();
    let n = cols.len();
    if n < 4 { return None; }
    cols[n - 3].parse::<u64>().ok().map(|kb| kb * 1024)
}

/// What every phone gets: the smallest complete small-tier model + every complete essential ZIM
/// (one per variant group: the smaller complete one).
fn phone_files(cfg: &SurvivalCfg) -> Vec<(PathBuf, String, u64, Option<String>)> {
    let dir = kit_dir(cfg);
    let items = all_items(&manifest(), cfg);
    let mut out = vec![];
    if let Some(m) = items.iter().filter(|i| i.kind == "model" && i.tier == "small" && complete(item_state(i, &dir).0)).min_by_key(|i| i.bytes) {
        let p = dir.join(&m.rel);
        out.push((p.clone(), format!("{PHONE_DIR}/models/{}", url_file(&m.rel)), std::fs::metadata(&p).map(|x| x.len()).unwrap_or(m.bytes), read_sidecar(&p)));
    }
    let mut zims: Vec<&Item> = items.iter().filter(|i| i.kind == "zim" && i.essential && complete(item_state(i, &dir).0)).collect();
    zims.sort_by_key(|i| i.bytes);
    let mut slots: Vec<String> = vec![];
    zims.retain(|i| if slots.iter().any(|s| s == i.slot()) { false } else { slots.push(i.slot().to_string()); true });
    for z in zims {
        let p = dir.join(&z.rel);
        out.push((p.clone(), format!("{PHONE_DIR}/zim/{}", url_file(&z.rel)), std::fs::metadata(&p).map(|x| x.len()).unwrap_or(z.bytes), read_sidecar(&p)));
    }
    out
}

async fn replicate(st: &Arc<AppState>) {
    let cfg = st.settings.lock().await.survival.clone();
    if !(cfg.enabled && cfg.replicate) { phones().lock().unwrap_or_else(|e| e.into_inner()).clear(); return; }
    if REPL_BUSY.swap(true, Ordering::SeqCst) { return; }
    let files = phone_files(&cfg);
    let need: u64 = files.iter().map(|f| f.2).sum();
    let nodes: Vec<(String, String, Transport)> = st.nodes.lock().await.values()
        .filter(|n| n.online() && n.transport != Transport::Local).map(|n| (n.id.clone(), n.name.clone(), n.transport)).collect();
    let set = |v: PhoneView| { phones().lock().unwrap_or_else(|e| e.into_inner()).insert(v.id.clone(), v); };
    {
        let ids: std::collections::HashSet<&String> = nodes.iter().map(|n| &n.0).collect();
        phones().lock().unwrap_or_else(|e| e.into_inner()).retain(|k, _| ids.contains(k));
    }
    for (id, name, tr) in nodes {
        let mut v = PhoneView { id: id.clone(), name: name.clone(), need_bytes: need, total: files.len() as u32, ..Default::default() };
        if tr == Transport::Lan {
            v.link = "wifi".into(); v.state = "wifi".into();
            v.detail = "Копия набора — только по USB-кабелю (по Wi-Fi пока нет)".into();
            set(v); continue;
        }
        v.link = "usb".into();
        if files.is_empty() { v.state = "nokit".into(); v.detail = "Маленькая модель и основные ZIM ещё не скачаны на ПК".into(); set(v); continue; }
        v.free_bytes = st.adb.shell(&id, "df -k /storage/emulated/0").await.ok().as_deref().and_then(parse_df_avail);
        let mut copied = 0u32;
        let mut missing = vec![];
        for (local, remote, size, sha) in &files {
            let have = st.adb.shell(&id, &format!("stat -c %s '{remote}' 2>/dev/null")).await.ok().and_then(|s| s.trim().parse::<u64>().ok());
            if have == Some(*size) { copied += 1; } else { missing.push((local.clone(), remote.clone(), *size, sha.clone())); }
        }
        v.copied = copied;
        let miss_bytes: u64 = missing.iter().map(|m| m.2).sum();
        if missing.is_empty() { v.state = "ok".into(); v.detail = "Копия на месте".into(); set(v); continue; }
        if let Some(free) = v.free_bytes { if free < miss_bytes + (300 << 20) {
            v.state = "nospace".into();
            v.detail = format!("Мало места: нужно {:.1} ГБ, свободно {:.1} ГБ", miss_bytes as f64 / GIB, free as f64 / GIB);
            set(v); continue;
        } }
        for (local, remote, _size, sha) in missing {
            v.state = "copying".into(); v.detail = format!("Копирую {}", remote.rsplit('/').next().unwrap_or(""));
            set(v.clone());
            let dir = remote.rsplit_once('/').map(|x| x.0.to_string()).unwrap_or_default();
            let _ = st.adb.shell(&id, &format!("mkdir -p '{dir}'")).await;
            let local_s = local.to_string_lossy().into_owned();
            let r = st.adb.run_timeout(&["-s", &id, "push", &local_s, &remote], Duration::from_secs(4 * 3600)).await;
            if let Err(e) = r { v.state = "error".into(); v.detail = format!("adb push: {e:#}"); break; }
            if let Some(want) = sha {
                let got = st.adb.run_timeout(&["-s", &id, "shell", &format!("sha256sum '{remote}'")], Duration::from_secs(900)).await
                    .ok().and_then(|s| s.split_whitespace().next().map(|h| h.to_lowercase()));
                if got.as_deref().map(|g| g != want).unwrap_or(false) {
                    let _ = st.adb.shell(&id, &format!("rm -f '{remote}'")).await;
                    v.state = "error".into(); v.detail = "SHA-256 копии на телефоне не совпал — повторю".into(); break;
                }
            }
            v.copied += 1;
        }
        if v.state == "copying" { v.state = "ok".into(); v.detail = "Копия на месте".into(); }
        set(v);
    }
    REPL_BUSY.store(false, Ordering::SeqCst);
}

/// Background loop (spawned from main): phone copies every 2 min while the mode is on.
pub async fn run(st: Arc<AppState>) {
    tokio::time::sleep(Duration::from_secs(20)).await;
    loop {
        replicate(&st).await;
        tokio::time::sleep(Duration::from_secs(120)).await;
    }
}

// ---------------------------------------------------------------- status + commands

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemView {
    #[serde(flatten)]
    pub item: Item,
    pub state: String,
    pub have: u64,
    pub error: Option<String>,
    /// which levels include it
    pub levels: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LevelView { pub id: String, pub bytes: u64, pub missing: u64, pub fits: bool }

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurvivalStatus {
    pub cfg: SurvivalCfg,
    pub offline: bool,
    pub power_save: bool,
    pub kit_dir: String,
    pub free_bytes: u64,
    pub levels: Vec<LevelView>,
    /// biggest level that fits ("" = none)
    pub fit: String,
    /// level in use (cfg.level or fit)
    pub level: String,
    pub items: Vec<ItemView>,
    pub ready_bytes: u64,
    pub need_bytes: u64,
    pub dl: DlView,
    pub phones: Vec<PhoneView>,
    /// bytes one phone copy needs (small model + essential ZIM)
    pub phone_need_bytes: u64,
    pub own_files: u32,
    pub manifest_version: u32,
    pub manifest_updated: String,
}

pub async fn status(st: &AppState) -> SurvivalStatus {
    let cfg = st.settings.lock().await.survival.clone();
    let m = manifest();
    let dir = kit_dir(&cfg);
    let items = all_items(&m, &cfg);
    let free = free_bytes(&dir);
    let miss = missing_per_level(&items, &dir, &cfg);
    let fit = fit_level(&miss, free);
    let level = if LEVELS.contains(&cfg.level.as_str()) || cfg.level == CUSTOM { cfg.level.clone() } else if fit.is_empty() { "min".into() } else { fit.clone() };
    let dl = rt_get();
    let levels = LEVELS.iter().chain(std::iter::once(&CUSTOM)).map(|l| {
        let bytes = items.iter().filter(|i| selected(i, &cfg, l) && i.auto).map(|i| i.bytes).sum();
        let missing = miss.iter().find(|(id, _)| id == l).map(|x| x.1).unwrap_or(0);
        LevelView { id: l.to_string(), bytes, missing, fits: missing <= free.saturating_sub(RESERVE) }
    }).collect();
    let views: Vec<ItemView> = items.iter().map(|i| {
        let (s, have) = item_state(i, &dir);
        ItemView { item: i.clone(), state: s.into(), have, error: dl.errors.get(&i.id).cloned(),
                   levels: LEVELS.iter().chain(std::iter::once(&CUSTOM)).filter(|l| selected(i, &cfg, l)).map(|l| l.to_string()).collect() }
    }).collect();
    let in_lvl: Vec<&ItemView> = views.iter().filter(|v| v.levels.contains(&level) && v.item.auto).collect();
    let need_bytes = in_lvl.iter().map(|v| v.item.bytes).sum();
    let ready_bytes = in_lvl.iter().map(|v| if complete(&v.state) { v.item.bytes.max(v.have) } else { v.have }).sum();
    let small = items.iter().filter(|i| i.kind == "model" && i.tier == "small").map(|i| i.bytes).min().unwrap_or(0);
    let mut ess: HashMap<&str, u64> = HashMap::new();
    for i in items.iter().filter(|i| i.kind == "zim" && i.essential) {
        let e = ess.entry(i.slot()).or_insert(i.bytes);
        *e = (*e).min(i.bytes);
    }
    let phone_need_bytes = small + ess.values().sum::<u64>();
    let mut phones_v: Vec<PhoneView> = phones().lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect();
    phones_v.sort_by(|a, b| a.name.cmp(&b.name));
    SurvivalStatus { offline: offline(), power_save: power_save(), kit_dir: dir.display().to_string(), free_bytes: free,
                     levels, fit, level, items: views, ready_bytes, need_bytes, dl, phones: phones_v, phone_need_bytes,
                     own_files: own_files(&cfg).len() as u32, manifest_version: m.version, manifest_updated: m.updated, cfg }
}

#[tauri::command]
pub async fn survival_status(state: State<'_, Arc<AppState>>) -> Result<SurvivalStatus, String> { Ok(status(&state).await) }

#[tauri::command]
pub async fn survival_manifest() -> Result<Manifest, String> { Ok(manifest()) }

#[tauri::command]
pub async fn survival_set(state: State<'_, Arc<AppState>>, mut cfg: SurvivalCfg) -> Result<SurvivalStatus, String> {
    if !cfg.level.is_empty() && !LEVELS.contains(&cfg.level.as_str()) && cfg.level != CUSTOM { return Err(format!("неизвестный уровень {}", cfg.level)); }
    cfg.custom = normalize_custom(&cfg.custom, &all_items(&manifest(), &cfg));
    let c = cfg.custom_model.trim();
    if !c.is_empty() && !c.starts_with("http://") && !c.starts_with("https://") && !Path::new(c).is_file() {
        return Err(format!("«Своя модель»: файл {c} не найден (нужен URL .gguf или путь к файлу)"));
    }
    if (c.starts_with("http://") || c.starts_with("https://")) && !url_file(c).to_lowercase().ends_with(".gguf") {
        return Err("«Своя модель»: ссылка должна вести на файл .gguf".into());
    }
    let was_on = { let mut s = state.settings.lock().await; let w = s.survival.enabled; s.survival = cfg.clone(); w };
    state.save_settings().await;
    apply_flags(&cfg);
    if was_on != cfg.enabled { log::info!("survival mode {}", if cfg.enabled { "on" } else { "off" }); }
    if cfg.enabled && cfg.replicate { let st = state.inner().clone(); tauri::async_runtime::spawn(async move { replicate(&st).await; }); }
    Ok(status(&state).await)
}

#[tauri::command]
pub async fn survival_download(app: AppHandle, state: State<'_, Arc<AppState>>, level: Option<String>) -> Result<(), String> {
    if rt_get().running { return Err("уже идёт загрузка или копирование".into()); }
    PAUSE.store(false, Ordering::Relaxed);
    tauri::async_runtime::spawn(run_download(app, state.inner().clone(), level));
    Ok(())
}

#[tauri::command]
pub async fn survival_pause() -> Result<(), String> { PAUSE.store(true, Ordering::Relaxed); Ok(()) }

#[tauri::command]
pub async fn survival_export(app: AppHandle, state: State<'_, Arc<AppState>>, dest: String) -> Result<(), String> {
    if rt_get().running { return Err("уже идёт загрузка или копирование".into()); }
    let p = PathBuf::from(dest.trim());
    if !p.is_dir() { return Err(format!("папка {} не найдена", p.display())); }
    spawn_job(app.clone(), run_export(app, state.inner().clone(), p));
    Ok(())
}

#[tauri::command]
pub async fn survival_import(app: AppHandle, state: State<'_, Arc<AppState>>, src: String) -> Result<(), String> {
    if rt_get().running { return Err("уже идёт загрузка или копирование".into()); }
    let p = PathBuf::from(src.trim());
    if !p.is_dir() { return Err(format!("папка {} не найдена", p.display())); }
    spawn_job(app.clone(), run_import(app, state.inner().clone(), p));
    Ok(())
}

/// Native folder picker without a dialog plugin: PowerShell FolderBrowserDialog / osascript / zenity|kdialog.
/// Ok(None) = cancelled or no picker available (the UI keeps a text field).
#[tauri::command]
pub async fn survival_pick_folder(title: Option<String>) -> Result<Option<String>, String> {
    let title = title.unwrap_or_else(|| "Argus".into()).replace(['\'', '"', '`', '$'], "");
    let tries: Vec<(String, Vec<String>)> = if cfg!(windows) {
        vec![("powershell.exe".into(), vec!["-NoProfile".into(), "-STA".into(), "-Command".into(), format!(
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; \
             $d=New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description='{title}'; \
             if($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){{ $d.SelectedPath }}")])]
    } else if cfg!(target_os = "macos") {
        vec![("osascript".into(), vec!["-e".into(), format!("POSIX path of (choose folder with prompt \"{title}\")")])]
    } else {
        vec![("zenity".into(), vec!["--file-selection".into(), "--directory".into(), format!("--title={title}")]),
             ("kdialog".into(), vec!["--getexistingdirectory".into(), ".".into(), "--title".into(), title.clone()])]
    };
    for (bin, args) in tries {
        let out = crate::adb::hidden_command(&bin).args(&args).stdin(std::process::Stdio::null()).output().await;
        match out {
            Ok(o) => {
                let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
                return Ok(if s.is_empty() { None } else { Some(s) });
            }
            Err(_) => continue, // not installed: try the next one
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn kit() -> Manifest { serde_json::from_str(BUILTIN_MANIFEST).unwrap() }
    #[test]
    fn manifest_parses() {
        let m = kit();
        assert!(m.version >= 2);
        // every variant group has exactly one nopic and one maxi
        let mut g: HashMap<String, Vec<String>> = HashMap::new();
        for z in &m.zim { if let Some(gr) = &z.group { g.entry(gr.clone()).or_default().push(z.variant.clone().unwrap_or_default()); } }
        assert!(g.len() >= 4);
        for (k, v) in &g { let mut v = v.clone(); v.sort(); assert_eq!(v, vec!["maxi".to_string(), "nopic".to_string()], "{k}"); }
        assert!(!m.models.is_empty() && !m.zim.is_empty() && !m.docs.is_empty());
    }
    #[test]
    fn levels() {
        let m = kit();
        let it = all_items(&m, &SurvivalCfg::default());
        let lvl = |l: &str| it.iter().filter(|i| in_level(i, l, false)).map(|i| i.id.clone()).collect::<Vec<_>>();
        let (min, std, max) = (lvl("min"), lvl("std"), lvl("max"));
        assert!(min.len() < std.len() + 1 && std.len() < max.len());
        assert!(std.iter().any(|i| i == "wikipedia_ru_nopic"));
        assert!(!min.iter().any(|i| i == "wikipedia_ru_nopic"));
        // manual-only docs are never in a level
        assert!(it.iter().filter(|i| !i.auto).all(|i| !in_level(i, "max", false)));
        // max = nopic by default, maxi with «с картинками»; never both
        assert!(max.iter().any(|i| i == "wikipedia_en_nopic") && !max.iter().any(|i| i == "wikipedia_en_maxi"));
        let maxp: Vec<String> = it.iter().filter(|i| in_level(i, "max", true)).map(|i| i.id.clone()).collect();
        assert!(maxp.iter().any(|i| i == "wikipedia_en_maxi") && !maxp.iter().any(|i| i == "wikipedia_en_nopic"));
        assert!(min.iter().any(|i| i == "wikivoyage_ru_nopic"));
        let miss = vec![("min".to_string(), 5u64 << 30), ("std".to_string(), 30u64 << 30), ("max".to_string(), 120u64 << 30)];
        assert_eq!(fit_level(&miss, 40 << 30), "std");
        assert_eq!(fit_level(&miss, 1 << 30), "");
        assert_eq!(fit_level(&miss, 500 << 30), "max");
    }
    #[test]
    fn custom_kit() {
        let it = all_items(&kit(), &SurvivalCfg::default());
        let ids = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        // later pick of a group wins, unknown / manual-only ids dropped
        let n = normalize_custom(&ids(&["wikipedia_ru_nopic", "nope", "hesperian_wtnd", "ifixit_en", "wikipedia_ru_maxi", "ifixit_en"]), &it);
        assert_eq!(n, ids(&["ifixit_en", "wikipedia_ru_maxi"]));
        let cfg = SurvivalCfg { level: CUSTOM.into(), custom: n, ..Default::default() };
        let sel: Vec<&str> = it.iter().filter(|i| selected(i, &cfg, CUSTOM)).map(|i| i.id.as_str()).collect();
        assert_eq!(sel, vec!["wikipedia_ru_maxi", "ifixit_en"]);
        // old settings without `custom` / `pictures`
        let old: SurvivalCfg = serde_json::from_str(r#"{"enabled":true,"level":"std","offline":true}"#).unwrap();
        assert!(old.custom.is_empty() && !old.pictures && old.level == "std");
    }
    #[test]
    fn names() {
        assert_eq!(url_file("https://x/y/ATP%203-50x21.pdf?a=1"), "ATP_3-50x21.pdf");
        assert!(safe_rel("zim/a.zim") && !safe_rel("../a") && !safe_rel("/etc/x") && !safe_rel("C:/x"));
        assert_eq!(parse_df_avail("Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/fuse 100 40 60 40% /storage/emulated\n"), Some(60 * 1024));
    }
}
