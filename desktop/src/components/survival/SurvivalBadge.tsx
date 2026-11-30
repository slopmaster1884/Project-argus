import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Battery, CloudOff, Download, ExternalLink, FolderInput, HardDrive, Pause, Power, SlidersHorizontal, Smartphone, Usb, Wifi, X } from "lucide-react";
import clsx from "clsx";
import GadsdenFlag from "./GadsdenFlag";
import CustomKit from "./CustomKit";
import { bytes, onSurvivalProgress, pickFolder, survivalDownload, survivalExport, survivalImport, survivalPause, useSurvival, type Choice, type KitItem } from "../../lib/survival";
import { openExternal } from "../../lib/api";
import { tr, useLang } from "../../lib/i18n";
import { toastError } from "../../lib/errors";

export const levelName = (l: Choice | "") =>
  l === "custom" ? tr("Свой набор", "Custom kit") : l === "min" ? tr("Минимум", "Minimum") : l === "std" ? tr("Стандарт", "Standard") : l === "max" ? tr("Максимум", "Maximum") : tr("не влезает", "doesn't fit");

/** Polls survival_status and listens to survival-progress; mounted once (TopBar). */
function useSurvivalSync() {
  const refresh = useSurvival((s) => s.refresh);
  const setDl = useSurvival((s) => s.setDl);
  useEffect(() => {
    refresh();
    const iv = setInterval(refresh, 4000);
    let off: (() => void) | undefined;
    onSurvivalProgress(setDl).then((f) => (off = f));
    return () => { clearInterval(iv); off?.(); };
  }, [refresh, setDl]);
}

/** TopBar: the Gadsden flag in a glass plaque while survival mode is on; click → «Статус набора». */
export default function SurvivalBadge() {
  useSurvivalSync();
  useLang((s) => s.lang);
  const { status, panelOpen, setPanel } = useSurvival();
  const [tip, setTip] = useState<DOMRect | null>(null);
  if (!status?.cfg.enabled) return panelOpen ? createPortal(<SurvivalPanel />, document.body) : null;
  const busy = status.dl.running;
  return (
    <>
      <button aria-label={tr("Режим выживания включён", "Survival mode is on")} aria-describedby={tip ? "survival-tip" : undefined}
        onClick={() => { setTip(null); setPanel(!panelOpen); }} data-tour="survival"
        onMouseEnter={(e) => setTip(e.currentTarget.getBoundingClientRect())} onMouseLeave={() => setTip(null)}
        onFocus={(e) => setTip(e.currentTarget.getBoundingClientRect())} onBlur={() => setTip(null)}
        className={clsx("icon-btn relative w-auto px-1", panelOpen && "border-pl-blue/70 shadow-[0_0_14px_-4px_rgb(var(--accent-glow)/.9)]")}>
        <GadsdenFlag size={17} className="rounded-[2px]" />
        {busy && <span className="absolute -right-0.5 -top-0.5 h-2 w-2 animate-pulse rounded-full bg-pl-orange" />}
      </button>
      {/* portal: the glass header (backdrop-filter + overflow-hidden) would clip a tooltip inside it */}
      {tip && !panelOpen && createPortal(
        <span id="survival-tip" role="tooltip" style={{ top: tip.bottom + 8, left: tip.left + tip.width / 2 }}
          className="pointer-events-none fixed z-[70] -translate-x-1/2 whitespace-nowrap rounded-md border border-pl-line2/70 bg-pl-bg2 px-2 py-1 text-2xs text-pl-text shadow-lg">
          {tr("Режим выживания включён", "Survival mode is on")}{busy ? ` · ${tr("качаю набор", "downloading the kit")}` : ""}
        </span>, document.body)}
      {panelOpen && createPortal(<SurvivalPanel />, document.body)}
    </>
  );
}

function Row({ icon, k, v, tone }: { icon: JSX.Element; k: string; v: string; tone?: "ok" | "warn" | "dim" }) {
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="text-pl-dim">{icon}</span>
      <span className="text-pl-mute">{k}</span>
      <span className={clsx("ml-auto font-mono", tone === "ok" ? "text-pl-green" : tone === "warn" ? "text-pl-orange" : tone === "dim" ? "text-pl-dim" : "text-pl-text")}>{v}</span>
    </div>
  );
}

export function stateTag(it: KitItem, en: boolean) {
  const m: Record<string, [string, string]> = {
    ready: [en ? "verified" : "проверен", "text-pl-green border-pl-green/50"],
    unverified: [en ? "downloaded" : "скачан", "text-pl-green border-pl-green/40"],
    partial: [`${Math.round((it.have / Math.max(1, it.bytes)) * 100)}%`, "text-pl-orange border-pl-orange/50"],
    missing: [en ? "not yet" : "нет", "text-pl-dim border-pl-line2"],
    link: [en ? "manual" : "вручную", "text-pl-cyan border-pl-cyan/50"],
  };
  const [txt, cls] = it.error ? [en ? "error" : "ошибка", "text-pl-red border-pl-red/50"] : m[it.state];
  return <span className={clsx("tag shrink-0 border", cls)} title={it.error ?? undefined}>{txt}</span>;
}

/** «Статус набора»: what is downloaded / left, offline, power saving, phone copies, actions. */
export function SurvivalPanel() {
  const en = useLang((s) => s.lang) === "en";
  const { status, setPanel, update } = useSurvival();
  const ref = useRef<HTMLDivElement>(null);
  const [showAll, setShowAll] = useState(false);
  // ?survival-edit (mock screenshots): open straight on «Свой набор»
  const [edit, setEdit] = useState(() => typeof location !== "undefined" && location.search.includes("survival-edit"));
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") setPanel(false); };
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  }, [setPanel]);
  if (!status) return null;
  const { dl } = status;
  const lvlItems = status.items.filter((i) => i.levels.includes(status.level) || !i.auto || i.kind === "custom");
  const left = Math.max(0, status.needBytes - status.readyBytes);
  const pctDone = status.needBytes ? Math.min(100, (Math.max(status.readyBytes, dl.task === "download" ? dl.done : 0) / status.needBytes) * 100) : 0;
  const phonesOk = status.phones.filter((p) => p.state === "ok").length;
  const act = (f: () => Promise<unknown>) => f().catch(toastError);
  const doExport = () => act(async () => { const d = await pickFolder(tr("Куда экспортировать набор (флешка / SD)", "Where to export the kit (USB stick / SD)")); if (d) await survivalExport(d); });
  const doImport = () => act(async () => { const d = await pickFolder(tr("Папка с набором (argus-kit)", "Folder with the kit (argus-kit)")); if (d) await survivalImport(d); });
  const shown = showAll ? lvlItems : lvlItems.slice(0, 7);

  return (
    <div className="fixed inset-0 z-40" onClick={() => setPanel(false)}>
      <div ref={ref} role="dialog" aria-label={tr("Статус набора", "Kit status")} onClick={(e) => e.stopPropagation()}
        className={clsx("anim-pop absolute right-3 top-12 flex max-h-[calc(100vh-4.5rem)] max-w-[calc(100vw-1.5rem)] flex-col overflow-hidden rounded-xl border border-pl-line2/70 bg-pl-bg1/95 shadow-2xl backdrop-blur-md", edit ? "w-[600px]" : "w-[420px]")}>
        <div className="panel-head gap-2">
          {edit
            ? <button className="flex items-center gap-2 hover:text-pl-text" onClick={() => setEdit(false)} title={tr("К статусу", "Back to status")}><ArrowLeft size={12} /> {tr("Свой набор", "Custom kit")}</button>
            : <span className="flex items-center gap-2"><GadsdenFlag size={12} /> {tr("Статус набора", "Kit status")}</span>}
          <span className="ml-auto tag border border-pl-line2 normal-case text-pl-mute">{levelName(status.level)}</span>
          <button onClick={() => setPanel(false)} className="text-pl-dim hover:text-pl-text" title={tr("Закрыть", "Close")}><X size={13} /></button>
        </div>
        {edit ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-3"><CustomKit /></div>
        ) : (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          <section>
            <div className="flex items-baseline justify-between text-xs">
              <span className="text-pl-text">{tr("Скачано", "Downloaded")} {bytes(status.readyBytes, en)} / {bytes(status.needBytes, en)}</span>
              <span className="font-mono text-pl-mute">{left ? `${tr("осталось", "left")} ${bytes(left, en)}` : tr("всё на месте", "all here")}</span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-pl-bg4">
              <div className={clsx("h-full rounded-full", left ? "bg-pl-blue" : "bg-pl-green")} style={{ width: `${pctDone}%` }} />
            </div>
            {dl.running && (
              <div className="mt-1 truncate font-mono text-2xs text-pl-mute" title={dl.current ?? ""}>
                › {dl.task === "export" ? tr("экспорт", "export") : dl.task === "import" ? tr("импорт", "import") : ""} {dl.current ?? ""}{dl.bps ? ` · ${bytes(dl.bps, en)}/s` : ""}
              </div>
            )}
            {dl.paused && !dl.running && <div className="mt-1 text-2xs text-pl-orange">{tr("На паузе — «Докачать» продолжит с того же места", "Paused — “Resume” continues where it stopped")}</div>}
            {dl.error && <div className="mt-1 text-2xs leading-4 text-pl-red">{dl.error}</div>}
          </section>

          <section className="space-y-1.5 rounded-lg border border-pl-line/60 bg-pl-bg2/60 p-2.5">
            <Row icon={<CloudOff size={12} />} k={tr("Офлайн", "Offline")} v={status.offline ? tr("да", "yes") : tr("нет", "no")} tone={status.offline ? "ok" : "warn"} />
            <Row icon={<Battery size={12} />} k={tr("Энергосбережение", "Power saving")} v={status.powerSave ? tr("вкл", "on") : tr("выкл", "off")} tone={status.powerSave ? "ok" : "dim"} />
            <Row icon={<HardDrive size={12} />} k={tr("Свободно на диске ПК", "Free on this PC")} v={bytes(status.freeBytes, en)} />
            <Row icon={<Smartphone size={12} />} k={tr("Копии на телефонах", "Copies on phones")}
              v={status.cfg.replicate ? `${phonesOk} / ${status.phones.length}` : tr("выкл", "off")} tone={status.cfg.replicate && phonesOk ? "ok" : "dim"} />
            {status.cfg.replicate && status.phones.map((p) => (
              <div key={p.id} className="flex items-center gap-1.5 pl-5 text-2xs" title={p.detail}>
                {p.link === "usb" ? <Usb size={10} className="text-pl-dim" /> : <Wifi size={10} className="text-pl-dim" />}
                <span className="truncate text-pl-mute">{p.name}</span>
                <span className={clsx("ml-auto shrink-0", p.state === "ok" ? "text-pl-green" : p.state === "copying" ? "text-pl-cyan" : p.state === "wifi" || p.state === "nokit" ? "text-pl-dim" : "text-pl-orange")}>
                  {p.state === "ok" ? tr("копия есть", "copy ok") : p.state === "copying" ? tr("копирую…", "copying…") : p.state === "nospace" ? tr("мало места", "no space")
                    : p.state === "wifi" ? tr("только USB", "USB only") : p.state === "nokit" ? tr("набор не скачан", "kit not downloaded") : p.state === "error" ? tr("ошибка", "error") : "…"}
                </span>
              </div>
            ))}
          </section>

          <section>
            <div className="mb-1.5 flex items-center">
              <span className="label">{tr("Состав", "Contents")}</span>
              <button className="ml-auto flex items-center gap-1 text-2xs text-pl-blue hover:underline" onClick={() => setEdit(true)}>
                <SlidersHorizontal size={10} /> {tr("Свой набор: что качать", "Custom kit: what to download")}
              </button>
            </div>
            <ul className="space-y-1">
              {shown.map((it) => (
                <li key={it.id} className="flex items-center gap-2 text-xs">
                  <span className="w-10 shrink-0 font-mono text-2xs uppercase text-pl-dim">{it.kind === "custom" ? "gguf" : it.kind}</span>
                  <span className="min-w-0 flex-1 truncate text-pl-text" title={`${it.name}${it.license ? ` · ${it.license}` : ""}`}>
                    {it.name}
                    {it.kind === "zim" && !it.license && <span className="ml-1 text-2xs text-pl-orange">· {tr("лицензия не указана", "license not stated")}</span>}
                  </span>
                  {it.bytes > 0 && <span className="shrink-0 font-mono text-2xs text-pl-dim">{bytes(it.bytes, en)}</span>}
                  {it.state === "link"
                    ? <button className="tag shrink-0 border border-pl-cyan/50 text-pl-cyan hover:bg-pl-cyan/10" title={tr("Ручная загрузка: лицензия не разрешает распространять — откроется страница источника", "Manual download: the license does not allow redistribution — opens the source page")}
                        onClick={() => act(() => openExternal(it.url))}>{tr("вручную", "manual")} <ExternalLink size={9} /></button>
                    : stateTag(it, en)}
                </li>
              ))}
            </ul>
            {lvlItems.length > 7 && <button className="mt-1 text-2xs text-pl-blue hover:underline" onClick={() => setShowAll(!showAll)}>{showAll ? tr("свернуть", "less") : `${tr("ещё", "more")} ${lvlItems.length - 7}`}</button>}
          </section>
        </div>
        )}
        <div className="flex flex-wrap items-center gap-2 border-t border-pl-line/70 bg-pl-bg2 px-3 py-2.5">
          {dl.running && dl.task === "download"
            ? <button className="btn" onClick={() => act(survivalPause)}><Pause size={12} /> {tr("Пауза", "Pause")}</button>
            : <button className="btn-primary" disabled={dl.running || !left} onClick={() => act(() => survivalDownload())}><Download size={12} /> {tr("Докачать", "Resume download")}</button>}
          <button className="btn" disabled={dl.running} onClick={doExport} title={tr("Скопировать набор с проверкой SHA-256 и kit-index.json", "Copy the kit with SHA-256 checks and kit-index.json")}><Usb size={12} /> {tr("Экспорт на флешку", "Export to USB")}</button>
          <button className="btn" disabled={dl.running} onClick={doImport} title={tr("Импорт набора с флешки / SD", "Import a kit from USB / SD")}><FolderInput size={12} /></button>
          <button className="btn ml-auto" onClick={() => act(async () => { await update({ enabled: false }); setPanel(false); })}><Power size={12} /> {tr("Выключить режим", "Turn off")}</button>
        </div>
      </div>
    </div>
  );
}
