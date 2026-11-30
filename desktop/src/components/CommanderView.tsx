// «Командир»: простые таблицы группы (люди, дежурства, запасы, бартер) — локально, argus-commander.json в папке
// данных (commander.rs) — и «Сводка дня» от локальной модели по этим таблицам (кнопка или раз в день сама).
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { CalendarClock, Loader2, MessageSquarePlus, Package, Plus, Repeat2, ScrollText, Trash2, Users } from "lucide-react";
import { toastError } from "../lib/errors";
import { useCluster, COMMANDER_PROMPT_EN, COMMANDER_PROMPT_RU } from "../store/cluster";
import {
  commanderDeleteRow, commanderGet, commanderSaveRow, commanderSetSettings, commanderSummary, daysLeft, localDate,
  type CmdTable, type CommanderData,
} from "../lib/api";
import { tr, useLang } from "../lib/i18n";
import Markdown from "./Markdown";

type Col = { key: string; label: string; type?: "text" | "number" | "date"; ph?: string; w?: string };
type RowT = Record<string, string | number> & { id: string };

const cell = "h-7 w-full min-w-0 rounded border border-transparent bg-transparent px-1.5 text-xs text-pl-text outline-none hover:border-pl-line2 focus:border-pl-blue focus:bg-pl-bg0";

export default function CommanderView() {
  const lang = useLang((s) => s.lang);
  const { openInChat, pushToast } = useCluster();
  const [d, setD] = useState<CommanderData | null>(null);
  const [sumBusy, setSumBusy] = useState(false);
  useEffect(() => { commanderGet().then(setD).catch((e) => toastError(e)); }, []);

  const save = async (t: CmdTable, row: object) => { try { setD(await commanderSaveRow(t, row)); } catch (e) { toastError(e); } };
  const del = async (t: CmdTable, id: string) => { try { setD(await commanderDeleteRow(t, id)); } catch (e) { toastError(e); } };
  async function summary() {
    setSumBusy(true);
    try { const s = await commanderSummary(localDate(), lang); setD((x) => (x ? { ...x, lastSummary: s } : x)); } catch (e) { toastError(e); }
    setSumBusy(false);
  }
  async function settings(p: Partial<CommanderData["settings"]>) {
    if (!d) return;
    try { setD(await commanderSetSettings({ ...d.settings, ...p })); } catch (e) { toastError(e); }
  }
  function ask() {
    openInChat({ text: "", files: [], systemPrompt: lang === "en" ? COMMANDER_PROMPT_EN : COMMANDER_PROMPT_RU });
    pushToast("info", tr("Новый чат с «Командиром»: он видит таблицы группы и сначала ищет в библиотеке", "New chat with «Commander»: it sees the group's tables and searches the library first"));
  }

  if (!d) return <div className="flex h-full items-center justify-center text-xs text-pl-dim"><Loader2 size={14} className="mr-2 animate-spin" /> {tr("Загружаю…", "Loading…")}</div>;
  const today = localDate();
  const low = [...d.supplies].map((s) => ({ s, days: daysLeft(s) })).filter((x) => x.days != null).sort((a, b) => a.days! - b.days!);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto grid max-w-[1400px] gap-3 p-3 lg:p-4 xl:grid-cols-2">
        {/* summary + settings */}
        <section className="panel flex flex-col xl:col-span-2">
          <div className="panel-head">
            <span>{tr("Командир · сводка дня", "Commander · daily summary")}</span>
            <span className="flex items-center gap-2 normal-case tracking-normal">
              <button className="btn" onClick={ask}><MessageSquarePlus size={12} /> {tr("Спросить Командира", "Ask Commander")}</button>
              <button className="btn-primary" onClick={summary} disabled={sumBusy}>{sumBusy ? <Loader2 size={12} className="animate-spin" /> : <ScrollText size={12} />} {tr("Сводка дня", "Daily summary")}</button>
            </span>
          </div>
          <div className="grid gap-3 p-3 text-xs md:grid-cols-[minmax(0,1fr)_260px]">
            <div className="min-w-0">
              {d.lastSummary ? (
                <>
                  <div className="mb-1 font-mono text-2xs text-pl-dim">{d.lastSummary.date}{d.lastSummary.by ? ` · ${d.lastSummary.by}` : ""}{d.lastSummary.date !== today ? tr(" · не сегодня", " · not today") : ""}</div>
                  <div className="text-sm"><Markdown text={d.lastSummary.text} /></div>
                </>
              ) : (
                <div className="text-pl-mute">{tr("Сводки ещё нет. Заполните таблицы и нажмите «Сводка дня» — локальная модель напишет, каких запасов меньше всего, кто сегодня дежурит и на что обратить внимание.",
                  "No summary yet. Fill in the tables and press «Daily summary» — the local model will write which supplies run out first, who is on duty today and what to watch.")}</div>
              )}
              {low.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {low.slice(0, 4).map(({ s, days }) => (
                    <span key={s.id} className={clsx("tag border normal-case", dayTone(days!))}>{s.name}: {tr(`${Math.floor(days!)} дн.`, `${Math.floor(days!)} d`)}</span>
                  ))}
                </div>
              )}
            </div>
            <div className="space-y-2 border-t border-pl-line pt-3 md:border-l md:border-t-0 md:pl-3 md:pt-0">
              <Switch on={d.settings.autoDaily} set={(v) => settings({ autoDaily: v })} label={tr("Сводка каждый день сама", "Summary every day by itself")}
                sub={tr("когда открыт Argus и загружена модель", "while Argus is open and a model is loaded")} />
              <label className="flex items-center justify-between gap-2 text-pl-mute">{tr("после", "after")}
                <input type="time" value={d.settings.dailyAt || "08:00"} onChange={(e) => settings({ dailyAt: e.target.value })}
                  className="h-7 rounded border border-pl-line2 bg-pl-bg0 px-1.5 font-mono text-xs text-pl-text outline-none focus:border-pl-blue" />
              </label>
              <Switch on={d.settings.remote} set={(v) => settings({ remote: v })} label={tr("Командир в веб-чате и Telegram", "Commander in web chat and Telegram")}
                sub={tr("ответы с поиском по библиотеке; карточки — текстом", "answers search the library; cards as text")} />
              <div className="text-2xs text-pl-dim">{tr("Данные хранятся только на этом ПК: argus-commander.json.", "Data stays on this PC only: argus-commander.json.")}</div>
            </div>
          </div>
        </section>

        <Table title={tr("Запасы", "Supplies")} icon={Package} table="supplies" rows={d.supplies as unknown as RowT[]} onSave={save} onDelete={del}
          cols={[
            { key: "name", label: tr("Название", "Item"), ph: tr("Вода", "Water") },
            { key: "qty", label: tr("Кол-во", "Qty"), type: "number", w: "w-20" },
            { key: "unit", label: tr("Ед.", "Unit"), ph: tr("л", "l"), w: "w-14" },
            { key: "perDay", label: tr("Расход/день", "Use/day"), type: "number", w: "w-24" },
          ]}
          extra={{ label: tr("Хватит на", "Lasts"), render: (r) => { const v = daysLeft({ qty: Number(r.qty) || 0, perDay: Number(r.perDay) || 0 });
            return v == null ? <span className="text-pl-dim">—</span> : <span className={clsx("tag border", dayTone(v))}>{tr(`${Math.floor(v)} дн.`, `${Math.floor(v)} d`)}</span>; } }}
          blank={{ name: "", qty: 0, unit: "", perDay: 0, note: "" }} />

        <Table title={tr("Дежурства", "Duties")} icon={CalendarClock} table="duties" rows={d.duties as unknown as RowT[]} onSave={save} onDelete={del}
          hint={tr("Пустая дата — каждый день", "Empty date = every day")}
          highlight={(r) => !r.date || r.date === today}
          cols={[
            { key: "date", label: tr("Дата", "Date"), type: "date", w: "w-32" },
            { key: "time", label: tr("Время", "Time"), ph: "08:00–12:00", w: "w-28" },
            { key: "who", label: tr("Кто", "Who") },
            { key: "task", label: tr("Что", "Task") },
          ]}
          blank={{ date: "", time: "", who: "", task: "" }} />

        <Table title={tr("Люди", "People")} icon={Users} table="people" rows={d.people as unknown as RowT[]} onSave={save} onDelete={del}
          cols={[
            { key: "name", label: tr("Имя", "Name") },
            { key: "skills", label: tr("Навыки", "Skills"), ph: tr("медик, рация", "medic, radio") },
            { key: "health", label: tr("Здоровье", "Health") },
            { key: "note", label: tr("Заметка", "Note") },
          ]}
          blank={{ name: "", skills: "", health: "", note: "" }} />

        <Table title={tr("Журнал бартера", "Barter log")} icon={Repeat2} table="barter" rows={d.barter as unknown as RowT[]} onSave={save} onDelete={del}
          cols={[
            { key: "date", label: tr("Дата", "Date"), type: "date", w: "w-32" },
            { key: "gave", label: tr("Отдали", "Gave") },
            { key: "got", label: tr("Получили", "Got") },
            { key: "with", label: tr("С кем", "With") },
          ]}
          blank={{ date: today, gave: "", got: "", with: "", note: "" }} />
      </div>
    </div>
  );
}

const dayTone = (d: number) => (d < 3 ? "border-pl-red/60 text-pl-red" : d < 7 ? "border-pl-orange/60 text-pl-orange" : "border-pl-green/50 text-pl-green");

function Table({ title, icon: Icon, table, rows, cols, blank, onSave, onDelete, extra, hint, highlight }: {
  title: string; icon: typeof Users; table: CmdTable; rows: RowT[]; cols: Col[]; blank: Record<string, string | number>;
  onSave: (t: CmdTable, row: object) => Promise<void>; onDelete: (t: CmdTable, id: string) => Promise<void>;
  extra?: { label: string; render: (r: RowT) => React.ReactNode }; hint?: string; highlight?: (r: RowT) => boolean;
}) {
  return (
    <section className="panel flex min-w-0 flex-col">
      <div className="panel-head">
        <span className="flex items-center gap-1.5"><Icon size={12} /> {title} · {rows.length}</span>
        <button className="btn h-6 normal-case tracking-normal" onClick={() => onSave(table, blank)}><Plus size={12} /> {tr("Строка", "Row")}</button>
      </div>
      <div className="min-w-0 overflow-x-auto">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="border-b border-pl-line text-left text-2xs uppercase tracking-wider text-pl-dim">
              {cols.map((c) => <th key={c.key} className={clsx("px-2 py-1.5 font-semibold", c.w)}>{c.label}</th>)}
              {extra && <th className="w-20 px-2 py-1.5 font-semibold">{extra.label}</th>}
              <th className="w-8" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <EditRow key={r.id} r={r} cols={cols} extra={extra} hl={highlight?.(r)}
                onSave={(row) => onSave(table, row)} onDelete={() => onDelete(table, r.id)} />
            ))}
            {!rows.length && <tr><td colSpan={cols.length + 2} className="px-3 py-4 text-center text-pl-dim">{tr("Пусто — нажмите «+ Строка»", "Empty — press «+ Row»")}</td></tr>}
          </tbody>
        </table>
      </div>
      {hint && <div className="border-t border-pl-line px-3 py-1.5 text-2xs text-pl-dim">{hint}</div>}
    </section>
  );
}

/** One editable row: saved when a field loses focus (or Enter) and something changed. */
function EditRow({ r, cols, extra, hl, onSave, onDelete }: {
  r: RowT; cols: Col[]; extra?: { label: string; render: (r: RowT) => React.ReactNode }; hl?: boolean;
  onSave: (row: RowT) => Promise<void>; onDelete: () => void;
}) {
  const [v, setV] = useState<RowT>(r);
  const dirty = useRef(false);
  useEffect(() => { if (!dirty.current) setV(r); }, [r]);
  const commit = () => { if (!dirty.current) return; dirty.current = false; onSave(v); };
  return (
    <tr className={clsx("group border-b border-pl-line/60", hl && "bg-pl-blue/[.06]")}>
      {cols.map((c) => (
        <td key={c.key} className={clsx("px-1 py-0.5", c.w)}>
          <input className={clsx(cell, c.type === "number" && "text-right font-mono tabular-nums", c.type === "date" && "font-mono")}
            type={c.type === "number" ? "number" : c.type === "date" ? "date" : "text"} step="any" placeholder={c.ph}
            value={String(v[c.key] ?? "")}
            onChange={(e) => { dirty.current = true; setV({ ...v, [c.key]: c.type === "number" ? (e.target.value === "" ? 0 : Number(e.target.value)) : e.target.value }); }}
            onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
        </td>
      ))}
      {extra && <td className="px-2 py-0.5">{extra.render(v)}</td>}
      <td className="px-1 text-right">
        <button className="text-pl-dim opacity-0 hover:text-pl-red group-hover:opacity-100 focus:opacity-100" title={tr("Удалить", "Delete")} onClick={onDelete}><Trash2 size={12} /></button>
      </td>
    </tr>
  );
}

function Switch({ on, set, label, sub }: { on: boolean; set: (v: boolean) => void; label: string; sub?: string }) {
  return (
    <label className="flex cursor-pointer items-center justify-between gap-3">
      <span><span className="text-pl-text">{label}</span>{sub && <span className="block text-2xs text-pl-dim">{sub}</span>}</span>
      <button onClick={() => set(!on)} role="switch" aria-checked={on} className={clsx("relative h-4 w-8 shrink-0 rounded-full", on ? "bg-pl-blue2" : "bg-pl-bg4")}>
        <span className={clsx("absolute top-0.5 h-3 w-3 rounded-full bg-white", on ? "left-[18px]" : "left-0.5")} />
      </button>
    </label>
  );
}

/** Daily summary by itself (App): once a day after settings.dailyAt, when a model is loaded. */
export function useCommanderDaily() {
  const ready = useCluster((s) => s.run.status === "ready");
  useEffect(() => {
    if (!ready) return;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      try {
        const d = await commanderGet();
        const now = new Date();
        const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
        if (!d.settings.autoDaily || hhmm < (d.settings.dailyAt || "08:00") || d.lastSummary?.date === localDate(now)) return;
        busy = true;
        await commanderSummary(localDate(now), useLang.getState().lang);
        useCluster.getState().pushToast("ok", tr("«Командир»: сводка дня готова", "«Commander»: the daily summary is ready"));
      } catch { /* no data dir / model busy: try again next minute */ }
      finally { busy = false; }
    };
    tick();
    const t = setInterval(tick, 60_000);
    return () => clearInterval(t);
  }, [ready]);
}
