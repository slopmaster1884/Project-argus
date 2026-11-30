// «Библиотека»: офлайн-книги Kiwix (.zim) со ВСЕХ нод (kiwix-serve :50063 на каждой ноде + свой адрес), поиск по всем
// книгам и читалка (страницы через локальный прокси ядра в iframe-песочнице: без скриптов, другой origin, без Tauri API).
// Агент пользуется этим через инструменты library_search, library_open; в «Знаниях» — короткая карточка LibraryLink.
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { toastError } from "../lib/errors";
import { BookOpen, ChevronRight, HardDrive, Library, Loader2, MessageSquarePlus, RefreshCw, RotateCcw, Search, Settings2, Smartphone, Wifi, X } from "lucide-react";
import { useCluster } from "../store/cluster";
import {
  isTauri, kiwixSetUrl, libraryCurrent, libraryOverview, libraryProxy, libraryRead, librarySearch, librarySuggest, mockArticleHtml, splitContentPath,
  type KiwixBook, type LibraryOverview, type WikiHit,
} from "../lib/api";
import { tr } from "../lib/i18n";

/** «Знания»: the library moved to its own tab — a short card with a link. */
export function LibraryLink() {
  const setView = useCluster((s) => s.setView);
  const [ov, setOv] = useState<LibraryOverview | null>(null);
  useEffect(() => { libraryOverview().then(setOv).catch(() => {}); }, []);
  return (
    <section className="flex min-w-0 flex-col gap-3 bg-pl-bg0 p-4 text-xs xl:overflow-y-auto">
      <div className="flex items-center gap-2 text-sm text-pl-text"><BookOpen size={16} /> {tr("Библиотека", "Library")}</div>
      <p className="text-pl-mute">{tr("Офлайн-Википедия и другие книги Kiwix со всех нод кластера — поиск, читалка с картинками, карточки статей в чате.",
        "Offline Wikipedia and other Kiwix books from every node of the cluster — search, a reader with pictures, article cards in chat.")}</p>
      <div className="panel p-3 text-pl-mute">
        {ov === null ? tr("Проверяю…", "Checking…") : ov.books.length
          ? tr(`Книг: ${ov.books.length} на ${ov.sources.filter((x) => x.ok).length} источн.`, `${ov.books.length} books on ${ov.sources.filter((x) => x.ok).length} source(s)`)
          : tr("Книг пока нет: включите роль «Библиотека» на ноде или укажите адрес kiwix-serve.", "No books yet: turn on the «Library» role on a node or set a kiwix-serve address.")}
      </div>
      <button className="btn self-start" onClick={() => setView("library")}><Library size={13} /> {tr("Открыть библиотеку", "Open the library")}</button>
    </section>
  );
}

const fmtSize = (b: number) => (b <= 0 ? "" : b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} ${tr("ГБ", "GB")}` : `${Math.max(1, Math.round(b / 1024 ** 2))} ${tr("МБ", "MB")}`);
const fmtCount = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} ${tr("млн", "M")}` : n >= 1e3 ? `${Math.round(n / 1e3)} ${tr("тыс.", "K")}` : String(n));
const langLabel = (l: string) => l.split(",").map((x) => ({ rus: "RU", eng: "EN", ukr: "UK", deu: "DE", fra: "FR", spa: "ES" } as Record<string, string>)[x.trim()] ?? x.trim().toUpperCase()).join("/");
const field = "h-8 w-full rounded-md border border-pl-line2 bg-pl-bg0 px-2 text-sm text-pl-text outline-none focus:border-pl-blue";

type Page = { book: string; path: string; title: string };
/** kiwix paths arrive encoded (search) or not (OPDS, the model): encode once */
function safeEncode(p: string) { try { return encodeURI(decodeURI(p)); } catch { return encodeURI(p); } }

/** Вкладка «Библиотека»: книги по нодам, поиск по всем книгам, читалка. */
export default function LibraryView() {
  const { libraryTarget, clearLibraryTarget, openInChat } = useCluster();
  const [ov, setOv] = useState<LibraryOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [lang, setLang] = useState("");
  const [hits, setHits] = useState<WikiHit[] | null>(null);
  const [sugg, setSugg] = useState<WikiHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState<Page | null>(null);
  const [proxy, setProxy] = useState<string | null>(null);
  const [frameKey, setFrameKey] = useState(0);
  const [settings, setSettings] = useState(false);
  const [url, setUrl] = useState("");
  const [toChat, setToChat] = useState(false);

  async function refresh(fresh = false) {
    setLoading(true);
    try { const o = await libraryOverview(fresh); setOv(o); setUrl((u) => u || o.url); } catch (e) { toastError(e); }
    setLoading(false);
  }
  useEffect(() => { refresh(); libraryProxy().then(setProxy).catch(() => setProxy(null)); }, []);
  // «Открыть в библиотеке» from a chat card
  useEffect(() => {
    if (!libraryTarget) return;
    setPage({ book: libraryTarget.book, path: libraryTarget.path, title: libraryTarget.title ?? "" });
    setFrameKey((k) => k + 1);
    clearLibraryTarget();
  }, [libraryTarget, clearLibraryTarget]);
  // title suggestions while typing
  useEffect(() => {
    const t = q.trim();
    if (t.length < 2 || hits) { setSugg([]); return; }
    const h = setTimeout(() => { librarySuggest(t).then(setSugg).catch(() => setSugg([])); }, 250);
    return () => clearTimeout(h);
  }, [q, hits]);

  const groups = useMemo(() => (ov?.sources ?? []).map((s) => ({ s, books: (ov?.books ?? []).filter((b) => b.node === s.node && (!lang || b.language.includes(lang === "ru" ? "rus" : "eng"))) })), [ov, lang]);
  const total = ov?.books.reduce((a, b) => a + b.size, 0) ?? 0;

  async function search() {
    const t = q.trim(); if (!t) return;
    setBusy(true); setHits(null); setSugg([]);
    try { setHits(await librarySearch(t, lang || undefined, 30)); } catch (e) { toastError(e); setHits([]); }
    setBusy(false);
  }
  function open(book: string, path: string, title = "") {
    setPage({ book, path, title }); setFrameKey((k) => k + 1); setSugg([]);
  }
  function openBook(b: KiwixBook) { open(b.name, b.path || `/content/${b.name}`, b.title); }
  async function saveUrl() {
    try { await kiwixSetUrl(url.trim()); setSettings(false); await refresh(true); } catch (e) { toastError(e); }
  }
  async function openInChatNow() {
    if (!page) return;
    setToChat(true);
    try {
      // the page the reader shows now (the user may have followed links inside it)
      const cur = await libraryCurrent().catch(() => null);
      const [book, rest] = cur ?? splitContentPath(page.path) ?? [page.book, page.path];
      const a = await libraryRead(book, cur ? `/content/${book}/${rest}` : page.path);
      openInChat({
        text: tr(`Расскажи коротко главное из статьи «${a.title}» и что из этого важно знать сейчас.`, `Briefly tell me the key points of the article «${a.title}» and what matters right now.`),
        files: [{ name: `${a.title}.txt`, size: a.text.length, text: `${a.title}\n${a.bookTitle || a.book} · ${a.path}\n\n${a.text}` }],
      });
    } catch (e) { toastError(e); }
    setToChat(false);
  }
  const src = page && proxy ? `${proxy}${page.path.startsWith("/") ? "" : "/"}${safeEncode(page.path)}` : null;

  return (
    <div className="grid h-full min-h-0 grid-cols-[minmax(280px,360px)_minmax(0,1fr)] gap-px bg-pl-line">
      {/* left: search + books by node */}
      <aside className="flex min-h-0 flex-col bg-pl-bg1">
        <div className="panel-head">
          <span>{tr("Библиотека", "Library")}{ov ? ` · ${ov.books.length}` : ""}</span>
          <span className="flex items-center gap-1 normal-case tracking-normal">
            <button className="icon-btn" title={tr("Свой адрес kiwix-serve", "Custom kiwix-serve address")} onClick={() => setSettings(!settings)}><Settings2 size={13} /></button>
            <button className="icon-btn" title={tr("Обновить список книг", "Refresh the book list")} onClick={() => refresh(true)} disabled={loading}>
              {loading ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}</button>
          </span>
        </div>
        {settings && (
          <div className="space-y-2 border-b border-pl-line p-3 text-xs text-pl-mute">
            <div>{tr("Адрес kiwix-serve на компьютере или в сети — добавляется к книгам нод.", "A kiwix-serve address on this PC or in the network — added to the nodes' books.")}</div>
            <div className="flex gap-2">
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://127.0.0.1:8090" className={`${field} font-mono`} />
              <button className="btn" onClick={saveUrl}>{tr("Сохранить", "Save")}</button>
            </div>
          </div>
        )}
        <div className="space-y-2 border-b border-pl-line p-3">
          <div className="relative flex gap-2">
            <input value={q} onChange={(e) => { setQ(e.target.value); setHits(null); }} onKeyDown={(e) => { if (e.key === "Enter") search(); if (e.key === "Escape") setSugg([]); }}
              placeholder={tr("Поиск по всем книгам: очистка воды", "Search all books: water purification")} className={field} />
            <button className="btn-primary h-8" disabled={!q.trim() || busy || !ov?.books.length} onClick={search}>
              {busy ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}</button>
            {sugg.length > 0 && (
              <div className="panel absolute left-0 right-10 top-9 z-20 max-h-64 overflow-y-auto py-1 text-xs">
                {sugg.map((h, i) => (
                  <button key={i} className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-pl-bg3" onClick={() => open(h.book, h.path, h.title)}>
                    <span className="truncate text-pl-text">{h.title}</span><span className="shrink-0 text-2xs text-pl-dim">{h.bookTitle || h.book}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="flex items-center gap-1 text-2xs">
            {[["", tr("все языки", "all languages")], ["ru", "RU"], ["en", "EN"]].map(([v, l]) => (
              <button key={v} onClick={() => { setLang(v); setHits(null); }}
                className={clsx("rounded-full border px-2 py-0.5", lang === v ? "border-pl-blue/70 bg-pl-blue/15 text-pl-text" : "border-pl-line2 text-pl-dim hover:text-pl-text")}>{l}</button>
            ))}
            {hits && <button className="ml-auto flex items-center gap-1 text-pl-dim hover:text-pl-text" onClick={() => setHits(null)}><X size={11} /> {tr("к книгам", "books")}</button>}
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {hits ? (
            hits.length === 0 ? <div className="p-4 text-xs text-pl-dim">{tr("Ничего не нашлось.", "Nothing found.")}</div> : (
              <div className="divide-y divide-pl-line">
                <div className="px-3 py-2 text-2xs text-pl-dim">{tr(`Найдено: ${hits.length}`, `Found: ${hits.length}`)}</div>
                {hits.map((h, i) => (
                  <button key={i} onClick={() => open(h.book, h.path, h.title)}
                    className={clsx("block w-full px-3 py-2.5 text-left text-xs hover:bg-pl-bg3", page?.path === h.path && "bg-pl-blue/10")}>
                    <div className="text-sm text-pl-text">{h.title}</div>
                    {h.snippet && <div className="mt-0.5 line-clamp-2 text-pl-mute">{h.snippet}</div>}
                    <div className="mt-0.5 truncate text-2xs text-pl-dim">{h.bookTitle || h.book}{h.nodeLabel ? ` · ${h.nodeLabel}` : ""}</div>
                  </button>
                ))}
              </div>
            )
          ) : ov && !ov.sources.length ? (
            <div className="space-y-2 p-4 text-xs text-pl-mute">
              <div className="text-pl-text">{tr("Библиотека не найдена", "No library found")}</div>
              <p>{tr("Включите роль «Библиотека» на ноде (Кластер → нода → Роли) и положите на телефон .zim-файлы Kiwix, или укажите адрес kiwix-serve (⚙).",
                "Turn on the «Library» role on a node (Cluster → node → Roles) and put Kiwix .zim files on the phone, or set a kiwix-serve address (⚙).")}</p>
              <p className="text-pl-dim">{tr("Книги: library.kiwix.org (Википедия, wikiHow, медицина…) — лицензии указаны у каждой книги.", "Books: library.kiwix.org (Wikipedia, wikiHow, medicine…) — each book lists its licence.")}</p>
            </div>
          ) : (
            <div>
              {groups.map(({ s, books }) => (
                <div key={s.node + s.base}>
                  <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-pl-line bg-pl-bg2/95 px-3 py-1.5 text-2xs text-pl-mute backdrop-blur">
                    {s.transport === "wifi" ? <Wifi size={12} /> : s.transport === "manual" ? <HardDrive size={12} /> : <Smartphone size={12} />}
                    <span className="min-w-0 truncate font-semibold text-pl-text" title={s.base}>{s.label}</span>
                    <span className="text-pl-dim">{s.transport === "manual" ? tr("свой адрес", "custom") : s.transport}</span>
                    <span className={clsx("ml-auto shrink-0", s.ok ? "text-pl-dim" : "text-pl-orange")} title={s.error}>{s.ok ? tr(`${books.length} кн.`, `${books.length} books`) : tr("не отвечает", "no answer")}</span>
                  </div>
                  {books.map((b) => (
                    <button key={b.name} onClick={() => openBook(b)}
                      className={clsx("flex w-full items-center gap-2 border-b border-pl-line/60 px-3 py-2 text-left text-xs hover:bg-pl-bg3", page?.book === b.name && "bg-pl-blue/10")}>
                      <BookOpen size={13} className="shrink-0 text-pl-blue" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-pl-text" title={b.summary}>{b.title || b.name}</span>
                        <span className="block truncate font-mono text-2xs text-pl-dim">{[langLabel(b.language), fmtSize(b.size), b.articleCount ? tr(`${fmtCount(b.articleCount)} статей`, `${fmtCount(b.articleCount)} articles`) : ""].filter(Boolean).join(" · ")}</span>
                      </span>
                      <ChevronRight size={12} className="shrink-0 text-pl-dim" />
                    </button>
                  ))}
                </div>
              ))}
              {ov && total > 0 && <div className="px-3 py-2 text-2xs text-pl-dim">{tr(`Всего ${fmtSize(total)}`, `Total ${fmtSize(total)}`)}</div>}
              {!ov && <div className="flex items-center gap-2 p-4 text-xs text-pl-dim"><Loader2 size={13} className="animate-spin" /> {tr("Собираю книги со всех нод…", "Collecting books from all nodes…")}</div>}
            </div>
          )}
        </div>
      </aside>

      {/* right: reader */}
      <section className="flex min-h-0 min-w-0 flex-col bg-pl-bg0">
        <div className="panel-head gap-2">
          <span className="min-w-0 truncate">{page ? (page.title || page.path.split("/").pop()?.replace(/_/g, " ") || page.book) : tr("Читалка", "Reader")}</span>
          {page && (
            <span className="flex shrink-0 items-center gap-1.5 normal-case tracking-normal">
              <button className="icon-btn" title={tr("Вернуться к началу статьи", "Back to the article")} onClick={() => setFrameKey((k) => k + 1)}><RotateCcw size={13} /></button>
              <button className="btn" onClick={openInChatNow} disabled={toChat}>{toChat ? <Loader2 size={12} className="animate-spin" /> : <MessageSquarePlus size={12} />} {tr("Открыть в чате", "Open in chat")}</button>
              <button className="icon-btn" title={tr("Закрыть", "Close")} onClick={() => setPage(null)}><X size={13} /></button>
            </span>
          )}
        </div>
        {page ? (
          <iframe key={frameKey} title={page.title || "article"} className="min-h-0 w-full flex-1 border-0 bg-white"
            // no scripts + no same-origin: the page cannot reach the app or the Tauri API; links still work
            sandbox="allow-popups" referrerPolicy="no-referrer"
            {...(src ? { src } : { srcDoc: isTauri ? `<p style="font:14px sans-serif;padding:16px">${tr("Прокси библиотеки не запустился", "The library proxy did not start")}</p>` : mockArticleHtml(page.path) })} />
        ) : (
          <ReaderEmpty />
        )}
      </section>
    </div>
  );
}

function ReaderEmpty() {
  return (
    <div className="dot-grid flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center text-xs text-pl-mute">
      <Library size={28} className="text-pl-blue" />
      <div className="text-sm text-pl-text">{tr("Выберите книгу или найдите статью", "Pick a book or search for an article")}</div>
      <div className="max-w-sm">{tr("Страницы открываются со стилями и картинками прямо с ноды. Работает без интернета.", "Pages open with their styles and pictures straight from the node. Works offline.")}</div>
    </div>
  );
}
