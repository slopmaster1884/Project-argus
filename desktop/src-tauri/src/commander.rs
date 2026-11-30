//! «Командир»: simple local tables for a group in an emergency — people, duties, supplies (→ «хватит на N дней»),
//! barter log — stored as JSON in the data dir (argus-commander.json), plus «Сводка дня» written by the local model
//! from these tables. The UI passes the local date (`today`, YYYY-MM-DD): the Rust side has no time-zone library.
//! The chat preset «Командир» (system prompt) lives in the UI (store/cluster.ts); the same prompt is used here for
//! the web chat and Telegram when `settings.remote` is on.
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{sync::{Arc, Mutex, OnceLock}, time::Duration};
use tauri::State;

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Person { pub id: String, pub name: String, pub skills: String, pub health: String, pub note: String }

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Duty {
    pub id: String,
    /// YYYY-MM-DD, empty = every day
    pub date: String,
    /// "08:00–12:00"
    pub time: String,
    pub who: String,
    pub task: String,
}

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Supply { pub id: String, pub name: String, pub qty: f64, pub unit: String, pub per_day: f64, pub note: String }

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Barter {
    pub id: String, pub date: String, pub gave: String, pub got: String,
    #[serde(rename = "with")]
    pub with_whom: String,
    pub note: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// write «Сводка дня» once a day by itself (the UI checks the clock)
    pub auto_daily: bool,
    /// local time "HH:MM" after which the daily summary is due
    pub daily_at: String,
    /// web chat + Telegram answer as «Командир» (library search first, cards as text)
    pub remote: bool,
}
impl Default for Settings { fn default() -> Self { Self { auto_daily: false, daily_at: "08:00".into(), remote: false } } }

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Summary { pub date: String, pub text: String, pub by: String, pub at: u64 }

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Data {
    pub people: Vec<Person>,
    pub duties: Vec<Duty>,
    pub supplies: Vec<Supply>,
    pub barter: Vec<Barter>,
    pub settings: Settings,
    pub last_summary: Option<Summary>,
}

pub const PROMPT_RU: &str = "Ты — «Командир»: спокойный координатор небольшой группы людей в чрезвычайной ситуации (нет связи, нет электричества, эвакуация, стихийное бедствие). Говори коротко, спокойно и по шагам, без паники и без драматизма. Сначала безопасность людей, потом вода, тепло, еда, связь.\nПравила:\n1. Сначала ищи ответ в офлайн-библиотеке (инструмент library_search, затем library_open) и прикладывай найденную статью; если статей нет — честно скажи, что отвечаешь по общим знаниям.\n2. Любые цифры, дозировки лекарств, нормы воды и еды — только со ссылкой на статью [N] и с предупреждением сверить со статьёй и, если можно, с медиком.\n3. Не давай инструкций по изготовлению или применению оружия, взрывчатки, ядов и ловушек против людей — откажи коротко и предложи безопасную альтернативу.\n4. При угрозе жизни первым пунктом — позвать помощь (112, если есть связь) и первая помощь.\n5. Если в сообщении есть данные группы (люди, дежурства, запасы) — опирайся на них, отвечай простыми таблицами и списками.";
pub const PROMPT_EN: &str = "You are «Commander»: a calm coordinator of a small group of people in an emergency (no connectivity, no power, evacuation, natural disaster). Speak briefly, calmly and step by step, without panic or drama. People's safety first, then water, warmth, food, communication.\nRules:\n1. First look for the answer in the offline library (the library_search tool, then library_open) and attach the article you found; if there is none, say honestly that you answer from general knowledge.\n2. Any numbers, medicine doses, water and food norms — only with a reference to the article [N] and a warning to check it against the article and, if possible, with a medic.\n3. Never give instructions for making or using weapons, explosives, poisons or traps against people — refuse briefly and offer a safe alternative.\n4. If a life is at risk, the first point is to call for help (112/911 if there is a connection) and first aid.\n5. If the message contains the group's data (people, duties, supplies), rely on it and answer with simple tables and lists.";

const SUMMARY_RU: &str = "Ты — «Командир», спокойный координатор группы. По данным таблиц ниже напиши короткую сводку дня (до 12 строк, по-русски): 1) запасы, которых хватит меньше всего дней, и что сделать; 2) дежурства на сегодня; 3) кому из людей нужно внимание по здоровью; 4) одна-две главные задачи на день. Не выдумывай данных, которых нет в таблицах. Без паники.";
const SUMMARY_EN: &str = "You are «Commander», a calm group coordinator. From the tables below write a short summary of the day (up to 12 lines, in English): 1) supplies that will last the fewest days and what to do; 2) today's duties; 3) who needs attention because of health; 4) one or two main tasks for the day. Do not invent data that is not in the tables. No panic.";

fn lock() -> &'static Mutex<()> { static L: OnceLock<Mutex<()>> = OnceLock::new(); L.get_or_init(Default::default) }

fn path(st: &AppState) -> Option<std::path::PathBuf> { crate::queue::data_dir(st).map(|d| d.join("argus-commander.json")) }

pub fn load(st: &AppState) -> Data {
    path(st).and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save(st: &AppState, d: &Data) -> Result<(), String> {
    let p = path(st).ok_or("нет папки настроек")?;
    if let Some(dir) = p.parent() { let _ = std::fs::create_dir_all(dir); }
    let s = serde_json::to_string_pretty(d).map_err(|e| e.to_string())?;
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, s).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

fn modify<R>(st: &AppState, op: impl FnOnce(&mut Data) -> Result<R, String>) -> Result<Data, String> {
    let _g = lock().lock().unwrap_or_else(|e| e.into_inner());
    let mut d = load(st);
    op(&mut d)?;
    save(st, &d)?;
    Ok(d)
}

fn new_id() -> String {
    static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    format!("{t:x}{:x}", N.fetch_add(1, std::sync::atomic::Ordering::Relaxed))
}

fn now_s() -> u64 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0) }

trait Row: Clone + serde::de::DeserializeOwned { fn id_mut(&mut self) -> &mut String; }
impl Row for Person { fn id_mut(&mut self) -> &mut String { &mut self.id } }
impl Row for Duty { fn id_mut(&mut self) -> &mut String { &mut self.id } }
impl Row for Supply { fn id_mut(&mut self) -> &mut String { &mut self.id } }
impl Row for Barter { fn id_mut(&mut self) -> &mut String { &mut self.id } }

fn upsert<T: Row>(list: &mut Vec<T>, row: Value) -> Result<(), String> {
    let mut r: T = serde_json::from_value(row).map_err(|e| format!("неверная строка: {e}"))?;
    if r.id_mut().trim().is_empty() { *r.id_mut() = new_id(); }
    let id = r.id_mut().clone();
    match list.iter_mut().position(|x| *x.id_mut() == id) {
        Some(i) => list[i] = r,
        None => list.push(r),
    }
    Ok(())
}

fn remove<T: Row>(list: &mut Vec<T>, id: &str) { list.retain_mut(|x| *x.id_mut() != id); }

/// whole days the stock lasts (None: no daily use set)
pub fn days_left(s: &Supply) -> Option<f64> { if s.per_day > 0.0 { Some((s.qty / s.per_day).max(0.0)) } else { None } }

fn num(x: f64) -> String { if (x - x.round()).abs() < 1e-9 { format!("{}", x.round() as i64) } else { format!("{x:.1}") } }

/// The tables as compact text for the model (summary, chat context).
pub fn facts(d: &Data, today: &str, en: bool) -> String {
    let mut s = String::new();
    let mut sup: Vec<&Supply> = d.supplies.iter().collect();
    sup.sort_by(|a, b| days_left(a).unwrap_or(f64::MAX).partial_cmp(&days_left(b).unwrap_or(f64::MAX)).unwrap_or(std::cmp::Ordering::Equal));
    s += if en { "Supplies (fewest days first):\n" } else { "Запасы (сначала те, которых хватит на меньше дней):\n" };
    if sup.is_empty() { s += if en { "- none recorded\n" } else { "- не записаны\n" }; }
    for x in sup {
        let days = match days_left(x) { Some(v) => if en { format!("enough for {} days", v.floor() as i64) } else { format!("хватит на {} дн.", v.floor() as i64) }, None => if en { "daily use not set".into() } else { "расход не указан".into() } };
        s += &format!("- {}: {} {}, {} {}/{}; {}{}\n", x.name, num(x.qty), x.unit, if en { "use" } else { "расход" }, num(x.per_day), if en { "day" } else { "день" }, days,
                      if x.note.is_empty() { String::new() } else { format!(" ({})", x.note) });
    }
    s += &format!("\n{} {today}:\n", if en { "Duties for" } else { "Дежурства на" });
    let duties: Vec<&Duty> = d.duties.iter().filter(|x| x.date.trim().is_empty() || x.date.trim() == today).collect();
    if duties.is_empty() { s += if en { "- none\n" } else { "- нет\n" }; }
    for x in duties { s += &format!("- {} · {} · {}{}\n", x.time, x.who, x.task, if x.date.is_empty() { if en { " (every day)" } else { " (каждый день)" } } else { "" }); }
    s += if en { "\nPeople:\n" } else { "\nЛюди:\n" };
    if d.people.is_empty() { s += if en { "- none recorded\n" } else { "- не записаны\n" }; }
    for p in &d.people {
        s += &format!("- {}{}{}{}\n", p.name,
            if p.skills.is_empty() { String::new() } else { format!("; {}: {}", if en { "skills" } else { "навыки" }, p.skills) },
            if p.health.is_empty() { String::new() } else { format!("; {}: {}", if en { "health" } else { "здоровье" }, p.health) },
            if p.note.is_empty() { String::new() } else { format!("; {}", p.note) });
    }
    let recent: Vec<&Barter> = d.barter.iter().rev().take(5).collect();
    if !recent.is_empty() {
        s += if en { "\nRecent barter:\n" } else { "\nПоследний бартер:\n" };
        for b in recent { s += &format!("- {} · {} → {} · {}\n", b.date, b.gave, b.got, b.with_whom); }
    }
    s
}

fn http() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().no_proxy().connect_timeout(Duration::from_secs(3)).build().unwrap_or_default())
}

/// one non-streaming answer: the cluster model first, a ready «Помощник» as fallback → (text, who)
async fn complete(st: &AppState, system: &str, user: &str) -> Result<(String, String), String> {
    let mut targets = vec![(crate::features::main_api_base(), crate::features::main_model(st).await, "main")];
    if let Some((b, m)) = crate::features::helper_api_base(st).await { targets.push((b, m, "helper")); }
    let mut last = String::from("модель не запущена");
    for (base, model, kind) in targets {
        let msgs = json!([{ "role": "system", "content": system }, { "role": "user", "content": user }]);
        let mut body = json!({ "model": model.clone(), "messages": crate::features::prepare_messages(&base, &msgs).await, "stream": false, "max_tokens": 700 });
        if kind == "helper" { body["chat_template_kwargs"] = json!({ "enable_thinking": false }); }
        let r = match http().post(format!("{base}/v1/chat/completions")).json(&body).timeout(Duration::from_secs(600)).send().await {
            Ok(r) => r, Err(e) => { last = e.to_string(); continue; }
        };
        if !r.status().is_success() { last = format!("HTTP {}", r.status()); continue; }
        let v: Value = match r.json().await { Ok(v) => v, Err(e) => { last = e.to_string(); continue; } };
        let text = crate::helper::strip_think(v["choices"][0]["message"]["content"].as_str().unwrap_or(""));
        if !text.trim().is_empty() { return Ok((text, if kind == "main" { model } else { format!("Помощник · {model}") })); }
    }
    Err(last)
}

// ---------------------------------------------------------------- web chat / Telegram

pub fn remote_on(st: &AppState) -> bool { load(st).settings.remote }

/// System prompt + group data for the web chat and Telegram (features language).
pub fn remote_system(st: &AppState) -> String {
    let en = crate::features::get().lang == "en";
    let d = load(st);
    let today = String::new(); // no local date here: duties with a date are listed as they are
    let mut s = String::from(if en { PROMPT_EN } else { PROMPT_RU });
    s += if en { "\n\nThe library search has already been done for you: the articles are in the user's message.\n\nGroup data (local tables):\n" }
         else { "\n\nПоиск в библиотеке уже сделан за тебя: статьи — в сообщении пользователя.\n\nДанные группы (локальные таблицы):\n" };
    let mut f = facts(&d, &today, en);
    if !d.duties.iter().all(|x| x.date.is_empty()) {
        // without a local date, list every duty
        let all: Vec<String> = d.duties.iter().map(|x| format!("- {} {} · {} · {}", x.date, x.time, x.who, x.task)).collect();
        f += &format!("\n{}\n{}\n", if en { "All duties:" } else { "Все дежурства:" }, all.join("\n"));
    }
    s + &f
}

/// Prepends the system prompt and puts library articles into the last user message. Returns the hits (for text cards).
pub async fn prepare_remote(st: &AppState, messages: &mut Value, prompt: &str) -> Vec<crate::kiwix::WikiHit> {
    let sys = json!({ "role": "system", "content": remote_system(st) });
    let ctx = crate::kiwix::context_for(st, prompt, None, false).await;
    if let Some(arr) = messages.as_array_mut() {
        arr.retain(|m| m["role"] != "system");
        if let Some(c) = &ctx {
            if let Some(last) = arr.iter_mut().rev().find(|m| m["role"] == "user") {
                let c0 = last["content"].clone();
                last["content"] = match c0 {
                    Value::String(t) => Value::String(format!("{}{t}", c.block)),
                    Value::Array(mut parts) => { parts.insert(0, json!({ "type": "text", "text": c.block })); Value::Array(parts) }
                    other => other,
                };
            }
        }
        arr.insert(0, sys);
    }
    ctx.map(|c| c.hits).unwrap_or_default()
}

// ---------------------------------------------------------------- commands

#[tauri::command]
pub async fn commander_get(state: State<'_, Arc<AppState>>) -> Result<Data, String> { Ok(load(&state)) }

/// table: people | duties | supplies | barter; a row without id is added, with an id replaced.
#[tauri::command]
pub async fn commander_save_row(state: State<'_, Arc<AppState>>, table: String, row: Value) -> Result<Data, String> {
    modify(&state, |d| match table.as_str() {
        "people" => upsert(&mut d.people, row),
        "duties" => upsert(&mut d.duties, row),
        "supplies" => upsert(&mut d.supplies, row),
        "barter" => upsert(&mut d.barter, row),
        t => Err(format!("нет такой таблицы: {t}")),
    })
}

#[tauri::command]
pub async fn commander_delete_row(state: State<'_, Arc<AppState>>, table: String, id: String) -> Result<Data, String> {
    modify(&state, |d| {
        match table.as_str() {
            "people" => remove(&mut d.people, &id),
            "duties" => remove(&mut d.duties, &id),
            "supplies" => remove(&mut d.supplies, &id),
            "barter" => remove(&mut d.barter, &id),
            t => return Err(format!("нет такой таблицы: {t}")),
        }
        Ok(())
    })
}

#[tauri::command]
pub async fn commander_set_settings(state: State<'_, Arc<AppState>>, settings: Settings) -> Result<Data, String> {
    modify(&state, |d| { d.settings = settings; Ok(()) })
}

/// The tables as text (chat context for the «Командир» preset).
#[tauri::command]
pub async fn commander_facts(state: State<'_, Arc<AppState>>, today: String, lang: Option<String>) -> Result<String, String> {
    Ok(facts(&load(&state), today.trim(), lang.as_deref() == Some("en")))
}

/// «Сводка дня»: the local model writes it from the tables; saved as last_summary. Without a model: the facts themselves.
#[tauri::command]
pub async fn commander_summary(state: State<'_, Arc<AppState>>, today: String, lang: Option<String>) -> Result<Summary, String> {
    let en = lang.as_deref() == Some("en");
    let d = load(&state);
    let f = facts(&d, today.trim(), en);
    let (text, by) = match complete(&state, if en { SUMMARY_EN } else { SUMMARY_RU }, &f).await {
        Ok(x) => x,
        Err(e) => (format!("{}\n\n{f}", if en { format!("(the model is not running: {e} — the tables are shown as they are)") } else { format!("(модель не запущена: {e} — показаны данные таблиц)") }), "—".into()),
    };
    let sum = Summary { date: today.trim().to_string(), text, by, at: now_s() };
    let s2 = sum.clone();
    modify(&state, move |d| { d.last_summary = Some(s2); Ok(()) })?;
    Ok(sum)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn days_and_facts() {
        let mut d = Data::default();
        upsert(&mut d.supplies, json!({ "name": "Вода", "qty": 40, "unit": "л", "perDay": 12 })).unwrap();
        upsert(&mut d.supplies, json!({ "name": "Соль", "qty": 2, "unit": "кг", "perDay": 0 })).unwrap();
        upsert(&mut d.duties, json!({ "date": "", "time": "08:00–12:00", "who": "Аня", "task": "вода" })).unwrap();
        upsert(&mut d.duties, json!({ "date": "2026-12-01", "time": "20:00", "who": "Олег", "task": "костёр" })).unwrap();
        assert_eq!(days_left(&d.supplies[0]).map(|x| x.floor() as i64), Some(3));
        assert!(!d.supplies[0].id.is_empty());
        let f = facts(&d, "2026-11-30", false);
        assert!(f.contains("хватит на 3 дн."));
        assert!(f.contains("Аня"));
        assert!(!f.contains("Олег"));
        let id = d.duties[0].id.clone();
        remove(&mut d.duties, &id);
        assert_eq!(d.duties.len(), 1);
    }
}
