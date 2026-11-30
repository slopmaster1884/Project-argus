//! «Библиотека»: offline Wikipedia & co. through kiwix-serve on EVERY node that runs it (the «Библиотека» role,
//! :50063 on the phone — USB: forwarded PC port from nodesvc.rs, Wi-Fi: http://<phone ip>:50063) plus an optional
//! manual URL (saved in argus-kiwix.json). Books come from /catalog/v2/entries (OPDS Atom) of each source,
//! search is /search?pattern=&books.name= (HTML, falls back to /suggest), reading strips a page to text (≤ 8000 chars).
//!
//! Reader proxy: a tiny HTTP server on 127.0.0.1:<random port> serves kiwix-serve's own paths
//! (/content/<book>/…, /skin/…, /raw/…) from the node that holds the book, so the UI can show real pages with
//! their styles and pictures in a sandboxed iframe (no scripts, separate origin, no Tauri API). Only GET of those
//! paths is forwarded, only to known kiwix bases — it is not an open proxy.
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::{Arc, Mutex, OnceLock}, time::{Duration, Instant}};
use tauri::State;
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, net::{TcpListener, TcpStream}};

/// first USB phone's forward; used when nodesvc has not listed the phone yet
const PHONE_URL: &str = "http://127.0.0.1:50163";
const MAX_READ: usize = 8000;
const CATALOG_TTL: Duration = Duration::from_secs(30);
const MAX_SEARCH_BOOKS: usize = 16;

#[derive(Serialize, Deserialize, Default)]
struct Cfg { #[serde(default)] url: String }

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Book {
    pub name: String, pub title: String, pub path: String, pub language: String, pub summary: String,
    /// .zim size in bytes (OPDS acquisition link `length`), 0 = unknown
    pub size: u64,
    pub article_count: u64,
    pub media_count: u64,
    /// source: device id, "manual" (URL from settings) or "usb" (first USB phone's forward)
    pub node: String,
    pub node_label: String,
    pub base: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct WikiHit {
    pub title: String,
    /// full kiwix path: /content/<book>/<article>
    pub path: String,
    pub snippet: String,
    pub book: String,
    pub book_title: String,
    pub node_label: String,
    /// pictures of the article (only the top hits of a search, see search_all); empty for nopic books
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<LibImage>,
}

/// A picture of an article: `path` = /content/<book>/… inside the same book, `url` = the same path on the reader
/// proxy (http://127.0.0.1:<port>/content/…, "" if the proxy did not start), `lib` = argus-lib://<book>/… for the model.
#[derive(Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LibImage { pub path: String, pub url: String, pub lib: String, pub caption: String }

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SourceView { pub node: String, pub label: String, pub base: String, pub transport: String, pub ok: bool, pub error: String, pub books: usize }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryView { pub url: String, pub sources: Vec<SourceView>, pub books: Vec<Book> }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KiwixInfo { pub url: String, pub base: Option<String>, pub phone: bool }

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Article { pub book: String, pub path: String, pub title: String, pub text: String, pub book_title: String, pub node_label: String, pub images: Vec<LibImage> }

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibContext { pub block: String, pub hits: Vec<WikiHit> }

#[derive(Clone)]
struct Source { node: String, label: String, base: String, transport: String }

fn cfg_path(st: &AppState) -> Option<std::path::PathBuf> { crate::queue::data_dir(st).map(|d| d.join("argus-kiwix.json")) }
fn load_cfg(st: &AppState) -> Cfg {
    cfg_path(st).and_then(|p| std::fs::read_to_string(p).ok()).and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn client() -> reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().no_proxy().connect_timeout(Duration::from_secs(3)).timeout(Duration::from_secs(20))
        .build().unwrap_or_default()).clone()
}

/// reader proxy: redirects are passed to the iframe (relative links must resolve against the final URL)
fn proxy_client() -> reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3)).timeout(Duration::from_secs(60)).build().unwrap_or_default()).clone()
}

/// (base, fetched at, books or error)
fn catalog() -> &'static Mutex<HashMap<String, (Instant, Result<Vec<Book>, String>)>> {
    static C: OnceLock<Mutex<HashMap<String, (Instant, Result<Vec<Book>, String>)>>> = OnceLock::new();
    C.get_or_init(Default::default)
}
/// book name → base of a node that has it (for the reader proxy and library_open)
fn book_bases() -> &'static Mutex<HashMap<String, String>> {
    static B: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
    B.get_or_init(Default::default)
}
/// last HTML page the reader showed: (book, path inside the book), and the base it came from
fn last_page() -> &'static Mutex<(Option<(String, String)>, String)> {
    static L: OnceLock<Mutex<(Option<(String, String)>, String)>> = OnceLock::new();
    L.get_or_init(Default::default)
}

async fn reachable(c: &reqwest::Client, base: &str) -> bool {
    c.get(format!("{base}/catalog/v2/root.xml")).timeout(Duration::from_millis(2500)).send().await.map(|r| r.status().as_u16() < 500).unwrap_or(false)
}

/// Manual URL (if set) + every node with a ready kiwix-serve; the first USB forward as a last resort.
async fn sources(st: &AppState) -> Vec<Source> {
    let mut out: Vec<Source> = Vec::new();
    let url = load_cfg(st).url.trim().trim_end_matches('/').to_string();
    if !url.is_empty() {
        let label = url.trim_start_matches("http://").trim_start_matches("https://").to_string();
        out.push(Source { node: "manual".into(), label, base: url, transport: "manual".into() });
    }
    let names: HashMap<String, String> = st.nodes.lock().await.values().map(|n| (n.id.clone(), n.name.clone())).collect();
    let ready = crate::nodesvc::nodesvc_list().await.unwrap_or_default().into_iter().filter(|s| s.service == "kiwix" && s.state == "ready");
    for s in ready {
        if out.iter().any(|o| o.base == s.base) { continue; }
        let label = names.get(&s.device).cloned().unwrap_or_else(|| s.device.clone());
        out.push(Source { node: s.device.clone(), label, base: s.base.clone(), transport: s.transport.clone() });
    }
    if !out.iter().any(|o| o.base == PHONE_URL) && !out.iter().any(|o| o.transport == "usb") {
        if reachable(&client(), PHONE_URL).await {
            out.push(Source { node: "usb".into(), label: "USB".into(), base: PHONE_URL.into(), transport: "usb".into() });
        }
    }
    out
}

/// First reachable source (old single-library commands and the agent's fallback).
async fn base(st: &AppState) -> Result<String, String> {
    let c = client();
    let list = sources(st).await;
    if list.is_empty() { return Err("Библиотека не найдена: нет ноды с библиотекой и не указан адрес kiwix-serve".into()); }
    for s in &list { if reachable(&c, &s.base).await { return Ok(s.base.clone()); } }
    Err("Библиотека не отвечает: ни одна нода с kiwix-serve не ответила".into())
}

async fn get_text(c: &reqwest::Client, url: &str) -> Result<String, String> {
    let r = c.get(url).send().await.map_err(|e| format!("библиотека не отвечает: {e}"))?;
    if !r.status().is_success() { return Err(format!("библиотека вернула {}", r.status())); }
    r.text().await.map_err(|e| e.to_string())
}

fn enc(s: &str) -> String {
    s.bytes().map(|b| match b {
        b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
        _ => format!("%{b:02X}"),
    }).collect()
}

fn tag_text(xml: &str, tag: &str) -> String {
    let open = format!("<{tag}");
    let mut from = 0;
    // "<name" must not match "<nameX": the next char is '>' or whitespace
    let a = loop {
        let Some(i) = xml[from..].find(&open) else { return String::new() };
        let i = from + i;
        match xml[i + open.len()..].chars().next() { Some('>') | Some(' ') | Some('\t') | Some('\n') | Some('\r') => break i, _ => from = i + open.len() }
    };
    let Some(gt) = xml[a..].find('>') else { return String::new() };
    if xml[a..a + gt].ends_with('/') { return String::new(); }
    let start = a + gt + 1;
    let close = format!("</{tag}>");
    let end = xml[start..].find(&close).map(|e| start + e).unwrap_or(start);
    crate::textx::decode_entities(xml[start..end].trim())
}

fn attr(tag: &str, name: &str) -> Option<String> {
    let k = format!(" {name}=\"");
    let a = tag.find(&k)? + k.len();
    let e = tag[a..].find('"')? + a;
    Some(crate::textx::decode_entities(&tag[a..e]))
}

/// OPDS Atom (/catalog/v2/entries) → books of one source.
pub fn parse_opds(xml: &str, src_node: &str, src_label: &str, src_base: &str) -> Vec<Book> {
    let mut out = Vec::new();
    for part in xml.split("<entry").skip(1) {
        let entry = part.split("</entry>").next().unwrap_or("");
        let mut path = String::new();
        let mut size = 0u64;
        for l in entry.split("<link").skip(1) {
            let t = format!(" {}", l.split('>').next().unwrap_or(""));
            let ty = attr(&t, "type").unwrap_or_default();
            if ty == "text/html" { path = attr(&t, "href").unwrap_or_default(); }
            if ty == "application/x-zim" { size = attr(&t, "length").and_then(|x| x.parse().ok()).unwrap_or(0); }
        }
        let name = tag_text(entry, "name");
        let name = if name.is_empty() { path.trim_start_matches("/content/").trim_matches('/').to_string() } else { name };
        if name.is_empty() { continue; }
        if path.is_empty() { path = format!("/content/{name}"); }
        let num = |t: &str| tag_text(entry, t).parse::<u64>().unwrap_or(0);
        out.push(Book {
            title: tag_text(entry, "title"), path, language: tag_text(entry, "language"), summary: tag_text(entry, "summary"),
            size, article_count: num("articleCount"), media_count: num("mediaCount"),
            node: src_node.into(), node_label: src_label.into(), base: src_base.into(), name,
        });
    }
    out
}

async fn fetch_books(c: &reqwest::Client, s: &Source) -> Result<Vec<Book>, String> {
    let xml = get_text(c, &format!("{}/catalog/v2/entries?count=500", s.base)).await?;
    Ok(parse_opds(&xml, &s.node, &s.label, &s.base))
}

/// Catalogs of all sources (cached for 30 s unless `fresh`).
async fn overview(st: &AppState, fresh: bool) -> (Vec<SourceView>, Vec<Book>) {
    let list = sources(st).await;
    let mut set = tokio::task::JoinSet::new();
    for s in list.clone() {
        let cached = if fresh { None } else {
            catalog().lock().unwrap_or_else(|e| e.into_inner()).get(&s.base).filter(|(t, _)| t.elapsed() < CATALOG_TTL).map(|(_, r)| r.clone())
        };
        set.spawn(async move {
            let r = match cached { Some(r) => r, None => {
                let r = match tokio::time::timeout(Duration::from_secs(8), fetch_books(&client(), &s)).await {
                    Ok(r) => r, Err(_) => Err("нет ответа за 8 с".to_string()),
                };
                catalog().lock().unwrap_or_else(|e| e.into_inner()).insert(s.base.clone(), (Instant::now(), r.clone()));
                r
            } };
            (s, r)
        });
    }
    let mut got: Vec<(Source, Result<Vec<Book>, String>)> = Vec::new();
    while let Some(r) = set.join_next().await { if let Ok(x) = r { got.push(x); } }
    // keep the source order (manual first, USB before Wi-Fi)
    got.sort_by_key(|(s, _)| list.iter().position(|x| x.base == s.base).unwrap_or(usize::MAX));
    let mut views = Vec::new();
    let mut books: Vec<Book> = Vec::new();
    {
        let mut map = book_bases().lock().unwrap_or_else(|e| e.into_inner());
        for (s, r) in got {
            let (ok, error, n) = match &r { Ok(b) => (true, String::new(), b.len()), Err(e) => (false, e.clone(), 0) };
            views.push(SourceView { node: s.node.clone(), label: s.label.clone(), base: s.base.clone(), transport: s.transport.clone(), ok, error, books: n });
            if let Ok(b) = r {
                for book in b {
                    map.entry(book.name.clone()).or_insert_with(|| book.base.clone());
                    books.push(book);
                }
            }
        }
    }
    (views, books)
}

/// Parses kiwix-serve's full-text search page: <li><a href="/content/book/A/Path">Title</a> … <cite>snippet</cite>
fn parse_search(html: &str, book: &str) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    let body = html.find("<ul").map(|i| &html[i..]).unwrap_or(html);
    for li in body.split("<li").skip(1) {
        let li = li.split("</li>").next().unwrap_or("");
        let Some(a) = li.find("<a") else { continue };
        let t = &li[a..];
        let Some(href) = attr(&format!(" {}", &t[2..].split('>').next().unwrap_or("")), "href") else { continue };
        if !href.starts_with('/') || href.contains("pattern=") || href.contains("start=") { continue; }
        let title = t.find('>').and_then(|g| t[g + 1..].find("</a>").map(|e| crate::textx::strip_html(&t[g + 1..g + 1 + e]))).unwrap_or_default();
        let snippet = li.find("<cite").map(|c| crate::textx::strip_html(li[c..].split("</cite>").next().unwrap_or("").split_once('>').map(|x| x.1).unwrap_or(""))).unwrap_or_default();
        if title.is_empty() { continue; }
        let _ = book;
        out.push((title, href, snippet));
    }
    out
}

async fn search_in(c: &reqwest::Client, book: &Book, q: &str) -> Vec<WikiHit> {
    let base = &book.base;
    let hit = |title: String, path: String, snippet: String| WikiHit {
        title, path, snippet, book: book.name.clone(), book_title: book.title.clone(), node_label: book.node_label.clone(), images: Vec::new(),
    };
    let url = format!("{base}/search?pattern={}&books.name={}&pageLength=10", enc(q), enc(&book.name));
    if let Ok(html) = get_text(c, &url).await {
        let hits: Vec<WikiHit> = parse_search(&html, &book.name).into_iter().map(|(t, p, s)| hit(t, p, s)).collect();
        if !hits.is_empty() { return hits; }
    }
    // older servers / books without a full-text index: title suggestions
    let content = book.path.trim_start_matches("/content/").trim_matches('/');
    for url in [format!("{base}/suggest?books.name={}&term={}&count=10", enc(&book.name), enc(q)),
                format!("{base}/suggest?content={}&term={}&count=10", enc(content), enc(q))] {
        let Ok(txt) = get_text(c, &url).await else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&txt) else { continue };
        let hits: Vec<WikiHit> = v.as_array().map(|a| a.iter().filter_map(|e| {
            let path = e.get("path").and_then(|p| p.as_str())?;
            if e.get("kind").and_then(|k| k.as_str()) == Some("pattern") { return None; }
            let path = if path.starts_with('/') { path.to_string() } else { format!("{}/{}", book.path.trim_end_matches('/'), path) };
            Some(hit(crate::textx::strip_html(e.get("label").or(e.get("value")).and_then(|l| l.as_str()).unwrap_or("")), path, String::new()))
        }).collect()).unwrap_or_default();
        if !hits.is_empty() { return hits; }
    }
    Vec::new()
}

/// "ru" → also "rus", "en" → "eng" … (kiwix uses ISO 639-3, comma-separated)
fn lang_matches(book_lang: &str, want: &str) -> bool {
    let w = want.trim().to_lowercase();
    if w.is_empty() { return true; }
    let alt = match w.as_str() { "ru" => "rus", "en" => "eng", "uk" => "ukr", "de" => "deu", "fr" => "fra", "es" => "spa", "it" => "ita", "pt" => "por", "zh" => "zho", "be" => "bel", "kk" => "kaz", x => x };
    book_lang.to_lowercase().split(',').map(str::trim).any(|l| l == w || l == alt)
}

/// Search across every book of every node, results interleaved by book (round-robin) so one big book does not hide the rest.
pub async fn search_all(st: &AppState, q: &str, lang: Option<&str>, limit: usize) -> Result<Vec<WikiHit>, String> {
    let q = q.trim().to_string();
    if q.is_empty() { return Ok(Vec::new()); }
    let (srcs, books) = overview(st, false).await;
    if books.is_empty() {
        return Err(if srcs.is_empty() { "Библиотека не найдена: нет ноды с библиотекой и не указан адрес kiwix-serve".into() } else { "В библиотеке нет книг".into() });
    }
    // one copy of a book (the same .zim on two phones)
    let mut seen = std::collections::HashSet::new();
    let mut list: Vec<Book> = books.into_iter().filter(|b| seen.insert(b.name.clone())).collect();
    if let Some(l) = lang.filter(|l| !l.trim().is_empty()) {
        let f: Vec<Book> = list.iter().filter(|b| lang_matches(&b.language, l)).cloned().collect();
        if !f.is_empty() { list = f; }
    }
    list.truncate(MAX_SEARCH_BOOKS);
    let mut set = tokio::task::JoinSet::new();
    for (i, b) in list.into_iter().enumerate() {
        let q = q.clone();
        set.spawn(async move { (i, tokio::time::timeout(Duration::from_secs(12), search_in(&client(), &b, &q)).await.unwrap_or_default()) });
    }
    let mut per: Vec<(usize, Vec<WikiHit>)> = Vec::new();
    while let Some(r) = set.join_next().await { if let Ok(x) = r { per.push(x); } }
    per.sort_by_key(|x| x.0);
    let mut out = Vec::new();
    let mut round = 0;
    loop {
        let mut any = false;
        for (_, hits) in &per {
            if let Some(h) = hits.get(round) { out.push(h.clone()); any = true; }
        }
        if !any || out.len() >= limit { break; }
        round += 1;
    }
    out.truncate(limit);
    attach_images(&mut out, IMG_HITS).await;
    Ok(out)
}

// ---------------------------------------------------------------- article pictures

const MAX_IMAGES: usize = 4;
/// search hits that get pictures (one extra page request each, in parallel)
const IMG_HITS: usize = 3;
const MIN_IMG_PX: u32 = 60;

fn num_attr(tag: &str, name: &str) -> Option<u32> {
    let v = attr(tag, name)?;
    let d: String = v.trim().chars().take_while(|c| c.is_ascii_digit()).collect();
    d.parse().ok()
}

/// src of an <img> resolved against the page path; only paths inside the same book (/content/<book>/…) pass.
fn resolve_src(src: &str, page: &str) -> Option<String> {
    let src = src.trim().split(['#', '?']).next().unwrap_or("");
    let low = src.to_ascii_lowercase();
    if src.is_empty() || low.starts_with("data:") || low.starts_with("//") || low.contains("://") || low.starts_with("javascript:") { return None; }
    let (book, _) = split_content(page)?;
    let joined = if src.starts_with('/') { src.to_string() } else {
        let dir = page.rsplit_once('/').map(|x| x.0).unwrap_or("");
        format!("{dir}/{src}")
    };
    let mut segs: Vec<&str> = Vec::new();
    for s in joined.split('/') {
        match s { "" | "." => {}, ".." => { segs.pop(); }, x => segs.push(x) }
    }
    let p = format!("/{}", segs.join("/"));
    if p.starts_with(&format!("/content/{book}/")) && !p.contains('\\') { Some(p) } else { None }
}

/// Caption of the picture at `at` (its <img> tag ends at `end`): <figcaption> of the same <figure>,
/// MediaWiki's .thumbcaption, else "".
fn caption_after(html: &str, end: usize) -> String {
    let rest = &html[end..];
    let mut lim = rest.len().min(3000);
    while !rest.is_char_boundary(lim) { lim -= 1; }
    if let Some(n) = rest[..lim].find("<img") { lim = n; }
    let win = &rest[..lim];
    let fig_end = win.find("</figure>").unwrap_or(win.len());
    if let Some(a) = win[..fig_end].find("<figcaption") {
        let inner = &win[a..fig_end];
        let inner = inner.split_once('>').map(|x| x.1).unwrap_or("");
        let inner = inner.split("</figcaption>").next().unwrap_or(inner);
        return crate::textx::strip_html(inner).split_whitespace().collect::<Vec<_>>().join(" ");
    }
    if let Some(a) = win.find("thumbcaption") {
        let inner = win[a..].split_once('>').map(|x| x.1).unwrap_or("");
        // <div class="magnify">…</div> sits inside the caption
        let mut inner = inner.to_string();
        if let Some(m) = inner.find("<div class=\"magnify\"") {
            if let Some(e) = inner[m..].find("</div>") { inner.replace_range(m..m + e + 6, ""); }
        }
        let inner = inner.split("</div>").next().unwrap_or("");
        return crate::textx::strip_html(inner).split_whitespace().collect::<Vec<_>>().join(" ");
    }
    String::new()
}

/// Up to `max` content pictures of an article page: (path inside the book, caption). Icons, flags, math and
/// tiny pictures (< 60 px by the width/height attributes) and svg icons are skipped; a nopic book gives none.
pub fn extract_images(html: &str, page: &str, max: usize) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut from = 0;
    while out.len() < max {
        let Some(i) = html[from..].find("<img") else { break };
        let i = from + i;
        let Some(gt) = html[i..].find('>') else { break };
        let end = i + gt + 1;
        from = end;
        let next = html[i + 4..].chars().next();
        if !matches!(next, Some(' ') | Some('\t') | Some('\n') | Some('\r')) { continue; }
        let tag = format!(" {}", &html[i + 4..end - 1].replace(['\n', '\r', '\t'], " "));
        let class = attr(&tag, "class").unwrap_or_default().to_ascii_lowercase();
        if ["icon", "flag", "mwe-math", "noviewer", "emoji", "logo"].iter().any(|k| class.contains(k)) { continue; }
        let (w, h) = (num_attr(&tag, "width"), num_attr(&tag, "height"));
        if w.is_some_and(|x| x < MIN_IMG_PX) || h.is_some_and(|x| x < MIN_IMG_PX) { continue; }
        let Some(src) = attr(&tag, "src").or_else(|| attr(&tag, "data-src")) else { continue };
        let Some(path) = resolve_src(&src, page) else { continue };
        let pl = path.to_ascii_lowercase();
        // svg: icons and pictograms unless they say they are big
        if pl.ends_with(".svg") && !(w.unwrap_or(0) >= 120 && h.unwrap_or(0) >= 120) { continue; }
        if out.iter().any(|(p, _)| *p == path) { continue; }
        let mut cap = caption_after(html, end);
        if cap.is_empty() { cap = attr(&tag, "alt").unwrap_or_default().trim().to_string(); }
        let cap: String = cap.chars().take(200).collect();
        out.push((path, cap));
    }
    out
}

/// (path, caption) → LibImage with the reader proxy URL and the argus-lib:// form.
async fn to_lib_images(list: Vec<(String, String)>) -> Vec<LibImage> {
    if list.is_empty() { return Vec::new(); }
    let port = proxy_port().await.ok();
    list.into_iter().map(|(path, caption)| LibImage {
        url: port.map(|p| format!("http://127.0.0.1:{p}{path}")).unwrap_or_default(),
        lib: format!("argus-lib://{}", path.trim_start_matches("/content/")),
        path, caption,
    }).collect()
}

/// Pictures for the first `n` hits (one page request each, in parallel, 5 s each).
async fn attach_images(hits: &mut [WikiHit], n: usize) {
    let mut set = tokio::task::JoinSet::new();
    for (i, h) in hits.iter().enumerate().take(n) {
        let base = book_bases().lock().unwrap_or_else(|e| e.into_inner()).get(&h.book).cloned();
        let Some(base) = base else { continue };
        let path = h.path.clone();
        set.spawn(async move {
            let url = format!("{base}{path}");
            let r = tokio::time::timeout(Duration::from_secs(5), get_text(&client(), &url)).await;
            (i, match r { Ok(Ok(html)) => extract_images(&html, &path, MAX_IMAGES), _ => Vec::new() })
        });
    }
    while let Some(r) = set.join_next().await {
        if let Ok((i, list)) = r { if let Some(h) = hits.get_mut(i) { h.images = to_lib_images(list).await; } }
    }
}

/// Bytes + content type of a picture inside a book (Telegram sendPhoto). `path` = /content/<book>/… or argus-lib://<book>/…
pub async fn image_bytes(st: &AppState, path: &str) -> Result<(Vec<u8>, String), String> {
    let p = match path.strip_prefix("argus-lib://") { Some(r) => format!("/content/{r}"), None => path.to_string() };
    if p.contains("..") { return Err("bad path".into()); }
    let (book, _) = split_content(&p).ok_or("не путь книги")?;
    let base = base_for_book(st, &book).await?;
    let r = client().get(format!("{base}{p}")).send().await.map_err(|e| e.to_string())?;
    if !r.status().is_success() { return Err(format!("библиотека вернула {}", r.status())); }
    let ct = r.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if !ct.starts_with("image/") { return Err(format!("не картинка: {ct}")); }
    let b = r.bytes().await.map_err(|e| e.to_string())?;
    if b.len() > 10 * 1024 * 1024 { return Err("картинка больше 10 МБ".into()); }
    Ok((b.to_vec(), ct))
}

/// "/content/<book>/<rest>" → (book, rest)
fn split_content(path: &str) -> Option<(String, String)> {
    let p = path.trim().trim_start_matches('/');
    let rest = p.strip_prefix("content/")?;
    let (book, art) = rest.split_once('/').unwrap_or((rest, ""));
    Some((book.to_string(), art.to_string()))
}

async fn base_for_book(st: &AppState, book: &str) -> Result<String, String> {
    if let Some(b) = book_bases().lock().unwrap_or_else(|e| e.into_inner()).get(book).cloned() { return Ok(b); }
    let _ = overview(st, true).await;
    if let Some(b) = book_bases().lock().unwrap_or_else(|e| e.into_inner()).get(book).cloned() { return Ok(b); }
    base(st).await
}

fn html_title(html: &str) -> String { crate::textx::strip_html(&tag_text(html, "title")) }

fn clip_text(text: String) -> String {
    if text.chars().count() > MAX_READ { text.chars().take(MAX_READ).collect::<String>() + "\n…[обрезано]" } else { text }
}

/// Article text by book + path (path may be the full /content/<book>/… or the part inside the book).
pub async fn read_article(st: &AppState, book: &str, path: &str) -> Result<Article, String> {
    let p = path.trim();
    let (book, rest) = match split_content(p) {
        Some((b, r)) => (b, r),
        None => {
            let b = book.trim().to_string();
            if b.is_empty() { return Err("не указана книга (book)".into()); }
            (b, p.trim_start_matches('/').to_string())
        }
    };
    let base = base_for_book(st, &book).await?;
    let url = format!("{base}/content/{book}/{rest}");
    let html = get_text(&client(), &url).await?;
    let page = format!("/content/{book}/{rest}");
    let images = to_lib_images(extract_images(&html, &page, MAX_IMAGES)).await;
    let title = { let t = html_title(&html); if t.is_empty() { rest.rsplit('/').next().unwrap_or(rest.as_str()).replace('_', " ") } else { t } };
    let (book_title, node_label) = {
        let cat = catalog().lock().unwrap_or_else(|e| e.into_inner());
        cat.get(&base).and_then(|(_, r)| r.as_ref().ok()).and_then(|v| v.iter().find(|b| b.name == book))
            .map(|b| (b.title.clone(), b.node_label.clone())).unwrap_or_default()
    };
    Ok(Article { path: page, book, title, text: clip_text(crate::textx::strip_html(&html)), book_title, node_label, images })
}

/// Library context for a chat prompt (Commander, web chat, Telegram): top hits + the text of the best article.
/// `pics`: list the article's pictures for the model (desktop chat renders ![…](argus-lib://…); Telegram/web chat do not).
pub async fn context_for(st: &AppState, q: &str, lang: Option<&str>, pics: bool) -> Option<LibContext> {
    let q: String = q.chars().take(200).collect();
    let hits = search_all(st, &q, lang, 4).await.ok()?;
    if hits.is_empty() { return None; }
    let mut block = String::from("Статьи из офлайн-библиотеки (Kiwix). Опирайся на них и ссылайся по номеру [N]; цифры и дозировки бери только из них и предупреди сверить со статьёй:\n\n");
    for (i, h) in hits.iter().enumerate() {
        block += &format!("[{}] «{}» — {} ({})\n", i + 1, h.title, if h.book_title.is_empty() { &h.book } else { &h.book_title }, h.path);
        if !h.snippet.is_empty() { block += &format!("{}\n", h.snippet); }
        if i == 0 {
            if let Ok(a) = read_article(st, &h.book, &h.path).await {
                let t: String = a.text.chars().take(3000).collect();
                block += &format!("Текст статьи [1]:\n{t}\n");
                if pics { block += &images_block(&a.images); }
            }
        }
        block.push('\n');
    }
    block += "---\n\n";
    Some(LibContext { block, hits })
}

/// Pictures for the model: it may put one into the answer as ![подпись](argus-lib://…).
pub fn images_block(images: &[LibImage]) -> String {
    if images.is_empty() { return String::new(); }
    let mut s = String::from("Картинки статьи (если подходит — приложи одну в ответ строкой ![подпись](адрес), адрес — ровно как здесь):\n");
    for im in images { s += &format!("- ![{}]({})\n", if im.caption.is_empty() { "рисунок" } else { &im.caption }, im.lib); }
    s
}

/// Cards as plain text (Telegram, web chat): title + snippet + path.
pub fn cards_text(hits: &[WikiHit]) -> String {
    let mut s = String::from("📚 Библиотека:\n");
    for h in hits {
        s += &format!("• {}{}\n", h.title, if h.book_title.is_empty() { String::new() } else { format!(" — {}", h.book_title) });
        if !h.snippet.is_empty() { let sn: String = h.snippet.chars().take(220).collect(); s += &format!("  {sn}\n"); }
        s += &format!("  {}\n", h.path);
    }
    s
}

// ---------------------------------------------------------------- reader proxy (127.0.0.1:<random>)

fn proxy_cell() -> &'static Mutex<Option<u16>> { static P: OnceLock<Mutex<Option<u16>>> = OnceLock::new(); P.get_or_init(Default::default) }

/// Starts the proxy on first use; returns its port.
pub async fn proxy_port() -> Result<u16, String> {
    let mut cell = proxy_cell().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(p) = *cell { return Ok(p); }
    let l = std::net::TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("прокси библиотеки: {e}"))?;
    l.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = l.local_addr().map_err(|e| e.to_string())?.port();
    log::info!("library proxy on 127.0.0.1:{port}");
    tauri::async_runtime::spawn(async move {
        let l = match TcpListener::from_std(l) { Ok(l) => l, Err(e) => { log::warn!("library proxy: {e}"); return; } };
        loop {
            let Ok((sock, _)) = l.accept().await else { tokio::time::sleep(Duration::from_millis(200)).await; continue };
            tauri::async_runtime::spawn(async move { let _ = serve(sock).await; });
        }
    });
    *cell = Some(port);
    Ok(port)
}

async fn reply(sock: &mut TcpStream, code: u16, ctype: &str, extra: &str, body: &[u8]) -> std::io::Result<()> {
    let reason = match code { 200 => "OK", 301 => "Moved Permanently", 302 => "Found", 304 => "Not Modified", 400 => "Bad Request", 404 => "Not Found", 405 => "Method Not Allowed", _ => "Bad Gateway" };
    // no scripts, no plugins, no forms; pictures/styles/fonts from this origin only
    let csp = "default-src 'self' data: blob:; script-src 'none'; object-src 'none'; form-action 'none'; base-uri 'self'; style-src 'self' 'unsafe-inline' data:; img-src 'self' data: blob:; media-src 'self' data: blob:";
    let head = format!("HTTP/1.1 {code} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nContent-Security-Policy: {csp}\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nCache-Control: max-age=300\r\n{extra}Connection: close\r\n\r\n", body.len());
    sock.write_all(head.as_bytes()).await?;
    sock.write_all(body).await?;
    sock.flush().await
}

async fn serve(mut sock: TcpStream) -> std::io::Result<()> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 4096];
    loop {
        let n = match tokio::time::timeout(Duration::from_secs(10), sock.read(&mut tmp)).await { Ok(Ok(n)) => n, _ => return Ok(()) };
        if n == 0 { return Ok(()); }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") { break; }
        if buf.len() > 32 * 1024 { return reply(&mut sock, 400, "text/plain", "", b"bad request").await; }
    }
    let head = String::from_utf8_lossy(&buf).to_string();
    let mut first = head.lines().next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("");
    let target = first.next().unwrap_or("/").to_string();
    if method != "GET" && method != "HEAD" { return reply(&mut sock, 405, "text/plain", "", b"GET only").await; }
    let path = target.split('?').next().unwrap_or("/");
    if path.contains("..") { return reply(&mut sock, 400, "text/plain", "", b"bad path").await; }
    let allowed = path.starts_with("/content/") || path.starts_with("/skin/") || path.starts_with("/raw/");
    if !allowed { return reply(&mut sock, 404, "text/plain", "", b"not found").await; }
    let book = split_content(path).map(|x| x.0).or_else(|| path.strip_prefix("/raw/").map(|r| r.split('/').next().unwrap_or("").to_string()));
    let base = book.as_ref().and_then(|b| book_bases().lock().unwrap_or_else(|e| e.into_inner()).get(b).cloned())
        .or_else(|| { let b = last_page().lock().unwrap_or_else(|e| e.into_inner()).1.clone(); if b.is_empty() { None } else { Some(b) } })
        .or_else(|| book_bases().lock().unwrap_or_else(|e| e.into_inner()).values().next().cloned());
    let Some(base) = base else { return reply(&mut sock, 404, "text/plain; charset=utf-8", "", "книга не найдена — откройте «Библиотеку» ещё раз".as_bytes()).await };
    let resp = match proxy_client().get(format!("{base}{target}")).send().await {
        Ok(r) => r,
        Err(e) => return reply(&mut sock, 502, "text/plain; charset=utf-8", "", format!("нода с библиотекой не отвечает: {e}").as_bytes()).await,
    };
    let code = resp.status().as_u16();
    let ctype = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("application/octet-stream").to_string();
    let mut extra = String::new();
    if (300..400).contains(&code) {
        if let Some(loc) = resp.headers().get("location").and_then(|v| v.to_str().ok()) {
            // absolute Location on the node → same path on this proxy
            let loc = loc.strip_prefix(base.as_str()).unwrap_or(loc);
            if !loc.contains('\r') && !loc.contains('\n') { extra = format!("Location: {loc}\r\n"); }
        }
    }
    if code == 200 && ctype.starts_with("text/html") {
        if let Some((b, rest)) = split_content(path) {
            *last_page().lock().unwrap_or_else(|e| e.into_inner()) = (Some((b, rest)), base.clone());
        }
    }
    let body = resp.bytes().await.unwrap_or_default();
    reply(&mut sock, code, &ctype, &extra, if method == "HEAD" { &[] } else { &body }).await
}

// ---------------------------------------------------------------- commands (old single-library names kept)

#[tauri::command]
pub async fn kiwix_info(state: State<'_, Arc<AppState>>) -> Result<KiwixInfo, String> {
    let url = load_cfg(&state).url;
    let b = base(&state).await.ok();
    Ok(KiwixInfo { phone: b.is_some() && b.as_deref() != Some(url.trim().trim_end_matches('/')), url, base: b })
}

#[tauri::command]
pub async fn kiwix_set_url(state: State<'_, Arc<AppState>>, url: String) -> Result<(), String> {
    let mut u = url.trim().trim_end_matches('/').to_string();
    if !u.is_empty() && !u.starts_with("http") { u = format!("http://{u}"); }
    let p = cfg_path(&state).ok_or("нет папки настроек")?;
    if let Some(d) = p.parent() { let _ = std::fs::create_dir_all(d); }
    catalog().lock().unwrap_or_else(|e| e.into_inner()).clear();
    std::fs::write(p, serde_json::to_string(&Cfg { url: u }).unwrap_or_default()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn kiwix_books(state: State<'_, Arc<AppState>>) -> Result<Vec<Book>, String> {
    Ok(overview(&state, false).await.1)
}

#[tauri::command]
pub async fn kiwix_search(state: State<'_, Arc<AppState>>, q: String) -> Result<Vec<WikiHit>, String> {
    search_all(&state, &q, None, 15).await
}

#[tauri::command]
pub async fn kiwix_read(state: State<'_, Arc<AppState>>, path: String) -> Result<String, String> {
    let p = path.trim();
    if p.starts_with("http") { // a full URL the model copied
        let html = get_text(&client(), p).await?;
        return Ok(clip_text(crate::textx::strip_html(&html)));
    }
    Ok(read_article(&state, "", p).await?.text)
}

/// All sources (nodes + manual URL) with their books.
#[tauri::command]
pub async fn library_overview(state: State<'_, Arc<AppState>>, fresh: Option<bool>) -> Result<LibraryView, String> {
    let (sources, books) = overview(&state, fresh.unwrap_or(false)).await;
    Ok(LibraryView { url: load_cfg(&state).url, sources, books })
}

#[tauri::command]
pub async fn library_search(state: State<'_, Arc<AppState>>, query: String, lang: Option<String>, limit: Option<usize>) -> Result<Vec<WikiHit>, String> {
    search_all(&state, &query, lang.as_deref(), limit.unwrap_or(20).clamp(1, 60)).await
}

/// Title suggestions while typing (first books that answer).
#[tauri::command]
pub async fn library_suggest(state: State<'_, Arc<AppState>>, query: String, book: Option<String>) -> Result<Vec<WikiHit>, String> {
    let q = query.trim().to_string();
    if q.is_empty() { return Ok(Vec::new()); }
    let (_, books) = overview(&state, false).await;
    let mut out = Vec::new();
    for b in books.iter().filter(|b| book.as_deref().map(|x| x == b.name).unwrap_or(true)).take(6) {
        let url = format!("{}/suggest?books.name={}&term={}&count=6", b.base, enc(&b.name), enc(&q));
        let Ok(txt) = get_text(&client(), &url).await else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&txt) else { continue };
        for e in v.as_array().cloned().unwrap_or_default() {
            if e.get("kind").and_then(|k| k.as_str()) == Some("pattern") { continue; }
            let Some(path) = e.get("path").and_then(|p| p.as_str()) else { continue };
            let path = if path.starts_with('/') { path.to_string() } else { format!("{}/{}", b.path.trim_end_matches('/'), path) };
            out.push(WikiHit { title: crate::textx::strip_html(e.get("label").or(e.get("value")).and_then(|l| l.as_str()).unwrap_or("")),
                path, snippet: String::new(), book: b.name.clone(), book_title: b.title.clone(), node_label: b.node_label.clone(), images: Vec::new() });
        }
        if out.len() >= 10 { break; }
    }
    out.truncate(10);
    Ok(out)
}

#[tauri::command]
pub async fn library_read(state: State<'_, Arc<AppState>>, book: String, path: String) -> Result<Article, String> {
    read_article(&state, &book, &path).await
}

/// Library context block + hits for a prompt (ChatView «Командир» without agent mode).
#[tauri::command]
pub async fn library_context(state: State<'_, Arc<AppState>>, query: String, lang: Option<String>) -> Result<Option<LibContext>, String> {
    Ok(context_for(&state, &query, lang.as_deref(), true).await)
}

/// Base URL of the reader proxy ("http://127.0.0.1:<port>"); pages are at <base>/content/<book>/<path>.
#[tauri::command]
pub async fn library_proxy() -> Result<String, String> {
    Ok(format!("http://127.0.0.1:{}", proxy_port().await?))
}

/// The page the reader shows now (after the user followed links inside it): [book, path inside the book].
#[tauri::command]
pub async fn library_current() -> Result<Option<(String, String)>, String> {
    Ok(last_page().lock().unwrap_or_else(|e| e.into_inner()).0.clone())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opds() {
        let xml = r#"<feed><entry><id>urn:uuid:1</id><title>Википедия</title><name>wikipedia_ru_all</name><language>rus</language>
<summary>Свободная энциклопедия</summary><articleCount>1900000</articleCount><mediaCount>10</mediaCount>
<link rel="http://opds-spec.org/acquisition/open-access" type="application/x-zim" href="https://x/w.zim" length="123456" />
<link type="text/html" href="/content/wikipedia_ru_all" /></entry></feed>"#;
        let b = parse_opds(xml, "R58", "Note10+", "http://127.0.0.1:50163");
        assert_eq!(b.len(), 1);
        assert_eq!(b[0].name, "wikipedia_ru_all");
        assert_eq!(b[0].size, 123456);
        assert_eq!(b[0].article_count, 1900000);
        assert_eq!(b[0].node_label, "Note10+");
    }
    #[test]
    fn paths_and_lang() {
        assert_eq!(split_content("/content/wiki/A/Москва"), Some(("wiki".into(), "A/Москва".into())));
        assert!(lang_matches("rus", "ru"));
        assert!(lang_matches("eng,rus", "en"));
        assert!(!lang_matches("eng", "ru"));
    }
    #[test]
    fn images() {
        let page = "/content/w/A/Узел";
        let html = r#"<p><img src="../I/flag.png" width="20" height="14"><img class="mw-icon" src="../I/x.png">
<figure><img src="../I/Bowline.jpg" alt="alt" width="220" height="180"><figcaption>Беседочный <b>узел</b></figcaption></figure>
<div class="thumb"><div class="thumbinner"><img src="./I/Reef.png.webp" width="200"><div class="thumbcaption"><div class="magnify"><a href="x"></a></div>Прямой узел</div></div></div>
<img src="../I/Icon.svg"><img src="https://evil/x.jpg" width="300"><img src="/content/other/I/y.jpg"><img src="../I/Bowline.jpg"><img src="../../../etc/z.jpg" width="200">
<img src="I/last.jpg" alt="Последняя"><img src="I/fifth.jpg"></p>"#;
        let v = extract_images(html, page, 4);
        assert_eq!(v, vec![
            ("/content/w/I/Bowline.jpg".to_string(), "Беседочный узел".to_string()),
            ("/content/w/A/I/Reef.png.webp".to_string(), "Прямой узел".to_string()),
            ("/content/w/A/I/last.jpg".to_string(), "Последняя".to_string()),
            ("/content/w/A/I/fifth.jpg".to_string(), String::new()),
        ]);
        assert!(extract_images("<p>nopic</p>", page, 4).is_empty());
        assert_eq!(resolve_src("../../x.jpg", "/content/w/A/B"), None);
    }
    #[test]
    fn search_page() {
        let html = r#"<ul><li><a href="/content/w/A/Байкал">Байкал</a><cite>озеро в Сибири</cite></li></ul>"#;
        let h = parse_search(html, "w");
        assert_eq!(h[0].0, "Байкал");
        assert_eq!(h[0].1, "/content/w/A/Байкал");
        assert_eq!(h[0].2, "озеро в Сибири");
    }
}
