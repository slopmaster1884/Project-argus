import { useState } from "react";
import { AlertTriangle, Check, ExternalLink, Smartphone } from "lucide-react";
import clsx from "clsx";
import { levelName, stateTag } from "./SurvivalBadge";
import { LEVELS, RESERVE, bytes, phoneNeedOf, presetIds, slot, useSurvival, type KitItem, type Level } from "../../lib/survival";
import { openExternal } from "../../lib/api";
import { tr, useLang } from "../../lib/i18n";
import { toastError } from "../../lib/errors";

type Variant = "nopic" | "maxi";
interface RowT { key: string; kind: KitItem["kind"]; items: KitItem[] }

/** "Wikipedia RU (maxi, with images)" → "Wikipedia RU" */
const baseName = (n: string) => n.replace(/\s*\((nopic|maxi)[^)]*\)\s*$/i, "");
const langTag = (l: string, en: boolean) => (l === "multi" ? (en ? "multi" : "мульти") : l.toUpperCase());

/**
 * «Свой набор»: every manifest item with a checkbox, size, license and state; one variant per wiki group;
 * a sticky summary (picked / already here / to download / free) and the phone copy check.
 * Any change saves `level: "custom"` + the picked ids. Used in the tutorial, «Статус набора» and «Возможности».
 */
/** `picturesToggle={false}`: the host already shows the «с картинками» checkbox (tutorial). */
export default function CustomKit({ className, picturesToggle = true }: { className?: string; picturesToggle?: boolean }) {
  const en = useLang((s) => s.lang) === "en";
  const { status, update } = useSurvival();
  const [vari, setVari] = useState<Record<string, Variant>>({});
  if (!status) return null;
  const { cfg } = status;
  const items = status.items.filter((i) => i.kind !== "custom");
  const own = status.items.find((i) => i.kind === "custom");
  const picks: string[] = status.level === "custom" ? cfg.custom : presetIds(items, status.level as Level, cfg.pictures);
  const picked = (id: string) => picks.includes(id);
  const save = (custom: string[], extra: Partial<typeof cfg> = {}) => update({ level: "custom", custom, ...extra }).catch(toastError);

  // rows: one per slot (variant group or item)
  const rows: RowT[] = [];
  for (const it of items) {
    const k = slot(it);
    const r = rows.find((x) => x.key === k);
    if (r) r.items.push(it); else rows.push({ key: k, kind: it.kind, items: [it] });
  }
  const shownOf = (r: RowT): KitItem => {
    const p = r.items.find((i) => picked(i.id));
    if (p) return p;
    const v = vari[r.key] ?? "nopic";
    return r.items.find((i) => i.variant === v) ?? r.items[0];
  };
  const toggle = (r: RowT) => {
    const ids = r.items.map((i) => i.id);
    if (ids.some(picked)) save(picks.filter((id) => !ids.includes(id)));
    else save([...picks, shownOf(r).id]);
  };
  const setVariant = (r: RowT, v: Variant) => {
    const target = r.items.find((i) => i.variant === v);
    if (!target) return;
    setVari({ ...vari, [r.key]: v });
    const ids = r.items.map((i) => i.id);
    if (ids.some(picked)) save([...picks.filter((id) => !ids.includes(id)), target.id]);
  };

  // totals over the picked auto items (+ «Своя модель», always in)
  const sel = status.items.filter((i) => i.auto && (picked(i.id) || i.kind === "custom"));
  const have = (i: KitItem) => (i.state === "ready" || i.state === "unverified" ? Math.max(i.bytes, i.have) : i.have);
  const total = sel.reduce((a, i) => a + i.bytes, 0);
  const already = sel.reduce((a, i) => a + have(i), 0);
  const left = Math.max(0, total - already);
  const room = Math.max(0, status.freeBytes - RESERVE);
  const fits = left <= room;
  const phone = phoneNeedOf(items, picked);

  const sections: [KitItem["kind"], string][] = [["model", tr("Модели", "Models")], ["zim", tr("Библиотеки ZIM", "ZIM libraries")], ["doc", tr("Документы", "Documents")]];

  const row = (r: RowT) => {
    const it = shownOf(r);
    const on = r.items.some((i) => picked(i.id));
    const manual = !it.auto;
    const pair = r.items.length > 1 ? (["nopic", "maxi"] as Variant[]).map((v) => r.items.find((i) => i.variant === v)).filter(Boolean) as KitItem[] : [];
    const about = (en ? it.about.en : it.about.ru) ?? it.about.en ?? "";
    return (
      <li key={r.key} className={clsx("flex gap-2.5 rounded-lg border px-2.5 py-2", on ? "border-pl-blue/50 bg-pl-blue2/10" : "border-pl-line/60 bg-pl-bg2/50")}>
        {manual
          ? <span className="mt-0.5 h-4 w-4 shrink-0" />
          : <button role="checkbox" aria-checked={on} aria-label={baseName(it.name)} onClick={() => toggle(r)}
              className={clsx("mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border", on ? "border-pl-blue bg-pl-blue text-white" : "border-pl-line2 bg-pl-bg3 hover:border-pl-blue")}>
              {on && <Check size={11} strokeWidth={3} />}
            </button>}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate text-xs text-pl-text" title={it.name}>{baseName(it.name)}</span>
            {it.lang && <span className="shrink-0 font-mono text-2xs text-pl-dim">{langTag(it.lang, en)}</span>}
            <span className="shrink-0 font-mono text-xs text-pl-mute">{it.bytes ? bytes(it.bytes, en) : "—"}</span>
          </div>
          {about && <div className="mt-0.5 text-2xs leading-4 text-pl-dim">{about}</div>}
          {pair.length === 2 && (
            <div className="mt-1.5 inline-flex overflow-hidden rounded border border-pl-line2/70 text-2xs" role="radiogroup" aria-label={tr("Вариант", "Variant")}>
              {pair.map((p) => (
                <button key={p.id} role="radio" aria-checked={p.id === it.id} onClick={() => setVariant(r, p.variant as Variant)}
                  className={clsx("px-2 py-0.5", p.id === it.id ? "bg-pl-blue2/30 text-pl-text" : "bg-pl-bg3 text-pl-mute hover:text-pl-text")}>
                  {p.variant === "maxi" ? tr("с картинками", "with images") : tr("без картинок", "no images")} · <span className="font-mono">{bytes(p.bytes, en)}</span>
                </button>
              ))}
            </div>
          )}
          <div className="mt-1 flex items-center gap-2 text-2xs">
            <span className={clsx("min-w-0 flex-1 truncate", it.license ? "text-pl-dim" : "text-pl-orange")} title={it.license ?? undefined}>
              {it.license ?? tr("лицензия не указана", "license not stated")}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1.5">
              {manual
                ? <button className="tag shrink-0 border border-pl-cyan/50 text-pl-cyan hover:bg-pl-cyan/10"
                    title={tr("Лицензия не разрешает распространять — откроется страница источника", "The license does not allow redistribution — opens the source page")}
                    onClick={() => openExternal(it.url).catch(toastError)}>{tr("вручную", "manual")} <ExternalLink size={9} /></button>
                : stateTag(it, en)}
            </span>
          </div>
        </div>
      </li>
    );
  };

  return (
    <div className={clsx("text-xs", className)}>
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        {LEVELS.map((l) => (
          <button key={l} className="btn h-6 px-2 text-2xs" onClick={() => save(presetIds(items, l, cfg.pictures))}>{tr("Как", "Like")} {levelName(l)}</button>
        ))}
        {picturesToggle && <label className="ml-auto flex cursor-pointer items-center gap-1.5 text-2xs text-pl-mute" title={tr("Для кнопок «Как …» и уровней: Википедия и Wikivoyage с картинками", "For the “Like …” buttons and levels: Wikipedia and Wikivoyage with images")}>
          <input type="checkbox" className="accent-[rgb(var(--pl-blue2))]" checked={cfg.pictures} onChange={(e) => update({ pictures: e.target.checked }).catch(toastError)} />
          {tr("вики с картинками", "wikis with images")}
        </label>}
      </div>

      {sections.map(([k, title]) => (
        <section key={k} className="mb-3">
          <div className="label mb-1.5">{title}</div>
          <ul className="space-y-1.5">{rows.filter((r) => r.kind === k).map(row)}</ul>
          {k === "model" && own && (
            <div className="mt-1.5 flex items-center gap-2 rounded-lg border border-pl-line/60 bg-pl-bg2/50 px-2.5 py-2 text-2xs text-pl-mute">
              <Check size={11} className="text-pl-blue" /> {tr("Своя модель", "Own model")}: <span className="min-w-0 flex-1 truncate font-mono">{own.name}</span> {stateTag(own, en)}
            </div>
          )}
        </section>
      ))}
      <p className="mb-2 text-2xs text-pl-dim">{tr("Снятая галочка не удаляет уже скачанные файлы.", "Unticking does not delete files already downloaded.")}</p>

      <div className="sticky bottom-0 z-10 -mx-1 rounded-lg border border-pl-line2/70 bg-[rgb(var(--pl-bg2))] px-2.5 py-2 shadow-[0_-8px_16px_-8px_rgb(0_0_0/.5)]">
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 font-mono text-2xs">
          <span className="text-pl-text">{tr("Выбрано", "Picked")}: {bytes(total, en)}</span>
          <span className="text-pl-green">{tr("уже есть", "already here")}: {bytes(already, en)}</span>
          <span className={left ? "text-pl-blue" : "text-pl-dim"}>{tr("докачать", "to download")}: {bytes(left, en)}</span>
          <span className="text-pl-mute">{tr("свободно на ПК", "free on PC")}: {bytes(status.freeBytes, en)}</span>
        </div>
        {!fits && (
          <div className="mt-1 flex items-start gap-1.5 text-2xs text-pl-orange">
            <AlertTriangle size={11} className="mt-0.5 shrink-0" />
            {tr(`Не влезет: не хватает ${bytes(left - room)} (оставляю 2 ГБ запаса). Снимите что-то большое или выберите другую папку набора.`,
              `Won't fit: ${bytes(left - room, true)} short (keeping a 2 GB reserve). Untick something big or pick another kit folder.`)}
          </div>
        )}
        <div className="mt-1.5 border-t border-pl-line/60 pt-1.5 text-2xs">
          <div className="flex items-center gap-1.5 text-pl-mute">
            <Smartphone size={11} className="shrink-0" />
            <span className="min-w-0 flex-1">
              {tr("На телефоны", "To phones")}: {phone.model ? tr("маленькая модель", "small model") : <span className="text-pl-orange">{tr("без модели (4B не выбрана)", "no model (4B not picked)")}</span>}
              {" + "}{phone.zims} {tr("основных ZIM", "essential ZIM")}
            </span>
            <span className="shrink-0 font-mono text-pl-text">{bytes(phone.bytes, en)}</span>
          </div>
          {!cfg.replicate && <div className="pl-4 text-pl-dim">{tr("копии на телефоны выключены", "phone copies are off")}</div>}
          {cfg.replicate && status.phones.length === 0 && <div className="pl-4 text-pl-dim">{tr("телефонов не видно — копия ляжет при подключении по USB", "no phones yet — the copy goes over USB when you plug one in")}</div>}
          {cfg.replicate && status.phones.map((p) => {
            const ok = p.freeBytes == null ? null : p.freeBytes >= phone.bytes + 300 * 2 ** 20;
            return (
              <div key={p.id} className="flex items-center gap-2 pl-4">
                <span className="min-w-0 truncate text-pl-mute">{p.name}</span>
                <span className={clsx("ml-auto shrink-0 font-mono", ok === null ? "text-pl-dim" : ok ? "text-pl-green" : "text-pl-orange")}>
                  {ok === null ? tr("только по USB", "USB only") : `${ok ? tr("влезет", "fits") : tr("не влезет", "won't fit")} · ${tr("свободно", "free")} ${bytes(p.freeBytes ?? 0, en)}`}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
