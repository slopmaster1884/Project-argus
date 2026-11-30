// «Знания»: поиск по своим файлам (индекс папки) и офлайн-библиотека (Kiwix: Википедия и др.).
// Агент пользуется этим через инструменты search_files, wiki_search, wiki_read.
import { useEffect, useState } from "react";
import { toastError } from "../lib/errors";
import { BookOpen, FolderSearch, Loader2, Search, Smartphone } from "lucide-react";
import { tr } from "../lib/i18n";
import { useCluster } from "../store/cluster";
import {
  onRagProgress, ragIndex, ragSearch, ragStatus,
  type RagHit, type RagStatus,
} from "../lib/api";
import { LibraryLink } from "./LibraryView";

const input = "h-8 w-full border border-pl-line2 bg-pl-bg0 px-2 text-sm text-pl-text outline-none focus:border-pl-blue";

export default function KnowledgeView() {
  return (
    <div className="grid h-full grid-cols-1 content-start gap-px overflow-y-auto bg-pl-line xl:grid-cols-2 xl:content-stretch xl:overflow-hidden">
      <FilesPanel />
      <LibraryLink />
    </div>
  );
}

function FilesPanel() {
  const { pushToast } = useCluster();
  const [st, setSt] = useState<RagStatus | null>(null);
  const [folder, setFolder] = useState("");
  const [url, setUrl] = useState("");
  const [phones, setPhones] = useState<boolean | null>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<RagHit[] | null>(null);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    let off: (() => void) | undefined;
    ragStatus().then((s) => { setSt(s); setFolder((f) => f || s.folder); setUrl((u) => u || s.customUrl); setPhones((p) => p ?? !!s.phones); }).catch(() => {});
    onRagProgress(setSt).then((f) => (off = f));
    return () => off?.();
  }, []);

  async function index() {
    try { setSt(await ragIndex(folder.trim(), url.trim() || null, !!phones)); } catch (e) { toastError(e); }
  }
  async function search() {
    setSearching(true); setHits(null);
    try { setHits(await ragSearch(query.trim(), 5)); } catch (e) { toastError(e); }
    setSearching(false);
  }

  return (
    <section className="flex min-w-0 flex-col gap-3 bg-pl-bg0 p-4 text-xs xl:overflow-y-auto">
      <div className="flex items-center gap-2 text-sm text-pl-text"><FolderSearch size={16} /> Поиск по моим файлам</div>
      <p className="text-pl-mute">Укажите папку с документами — я разберу их на кусочки и смогу находить нужное по смыслу, а не только по словам. Подходят .txt, .md, .docx и .pdf с текстом. Агент тоже сможет искать здесь.</p>
      <label className="block text-pl-mute">Папка
        <div className="mt-1 flex gap-2">
          <input value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="C:\Users\me\Documents" className={`${input} font-mono`} />
          <button className="btn-primary" disabled={(!folder.trim() && !phones) || st?.indexing} onClick={index}>
            {st?.indexing ? <Loader2 size={13} className="animate-spin" /> : null}{st?.files ? "Обновить" : "Проиндексировать"}
          </button>
        </div>
      </label>
      <label className="flex cursor-pointer items-start gap-2 text-pl-mute">
        <input type="checkbox" className="mt-0.5 accent-[rgb(var(--pl-blue2))]" checked={!!phones} disabled={st?.indexing}
          onChange={(e) => setPhones(e.target.checked)} />
        <span>
          <span className="flex items-center gap-1 text-pl-text"><Smartphone size={13} /> {tr("Файлы телефонов", "Phone files")}</span>
          <span className="block text-2xs text-pl-dim">{tr(
            "Папки, выбранные в Argus Node → «Папки для Argus». Только чтение, по ключу сопряжения: USB — сразу, Wi-Fi — после добавления по PIN. .txt, .md, .docx, .pdf, .html.",
            "Folders picked in Argus Node → “Folders for Argus”. Read-only, with the pairing key: USB right away, Wi-Fi after PIN pairing. .txt, .md, .docx, .pdf, .html.")}
            {st?.phoneFiles ? ` ${tr("В индексе с телефонов:", "Indexed from phones:")} ${st.phoneFiles}` : ""}</span>
        </span>
      </label>
      <details className="text-pl-dim">
        <summary className="cursor-pointer">Сервис поиска</summary>
        <p className="mt-1">По умолчанию — телефон с сервисом поиска, если подключён, иначе небольшая модель прямо на ПК (скачается один раз, ~140 МБ). Можно указать свой адрес llama-server с эмбеддингами:</p>
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://192.168.1.20:8081" className={`${input} mt-1 font-mono`} />
      </details>
      {st && (
        <div className="panel p-3 text-pl-mute">
          {st.indexing ? (
            <>
              <div className="flex justify-between"><span>{st.message}</span><span>{st.total ? Math.round((st.done / st.total) * 100) : 0}%</span></div>
              <div className="mt-1 h-1.5 overflow-hidden rounded bg-pl-bg3"><div className="h-full bg-pl-blue2 transition-all" style={{ width: `${st.total ? (st.done / st.total) * 100 : 3}%` }} /></div>
              {st.current && <div className="mt-1 truncate text-2xs text-pl-dim">{st.current}</div>}
            </>
          ) : st.files ? (
            <div>В индексе {st.files} файл(ов), {st.chunks} фрагментов{st.model ? ` · модель ${st.model}` : ""}{st.message ? <div className="mt-1 text-2xs text-pl-dim">{st.message}</div> : null}</div>
          ) : <div>{st.message || "Индекса пока нет."}</div>}
          {st.errors.length > 0 && (
            <details className="mt-1 text-2xs text-pl-orange"><summary className="cursor-pointer">Не прочитано: {st.errors.length}</summary>
              {st.errors.slice(0, 50).map((e, i) => <div key={i} className="mt-0.5 break-all">{e}</div>)}</details>
          )}
        </div>
      )}
      <div className="label mt-2">Проверить поиск</div>
      <div className="flex gap-2">
        <input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && query.trim()) search(); }}
          placeholder="Например: сроки оплаты по договору" className={input} />
        <button className="btn" disabled={!query.trim() || searching || !st?.chunks} onClick={search}>
          {searching ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />} Найти
        </button>
      </div>
      {hits && hits.length === 0 && <div className="text-pl-dim">Ничего похожего не нашлось.</div>}
      {hits?.map((h, i) => (
        <div key={i} className="panel p-3">
          <div className="flex justify-between gap-2 text-2xs text-pl-dim"><span className="truncate font-mono" title={h.source}>{h.source}</span><span>{h.score.toFixed(2)}</span></div>
          <div className="mt-1 whitespace-pre-wrap text-pl-text">{h.text}</div>
        </div>
      ))}
    </section>
  );
}
