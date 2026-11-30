import { useEffect, useState } from "react";
import { FolderOpen } from "lucide-react";
import clsx from "clsx";
import GadsdenFlag from "./GadsdenFlag";
import CustomKit from "./CustomKit";
import { levelName } from "./SurvivalBadge";
import { Toggle } from "../WebChatCard";
import { LEVELS, bytes, pickFolder, presetIds, useSurvival, type SurvivalCfg } from "../../lib/survival";
import { tr, useLang } from "../../lib/i18n";
import { toastError } from "../../lib/errors";

const input = "w-full rounded border border-pl-line2 bg-pl-bg2 px-2 py-1 font-mono text-xs text-pl-text outline-none focus:border-pl-blue";

/** «Возможности» → «Режим выживания»: the switch and its options. */
export default function SurvivalCard() {
  const en = useLang((s) => s.lang) === "en";
  const { status, update, refresh, setPanel } = useSurvival();
  const cfg = status?.cfg;
  const [custom, setCustom] = useState("");
  const [own, setOwn] = useState("");
  const [kit, setKit] = useState("");
  useEffect(() => { if (!status) refresh(); }, [status, refresh]);
  useEffect(() => { if (cfg) { setCustom(cfg.customModel); setOwn(cfg.ownDir); setKit(cfg.kitDir); } }, [cfg?.customModel, cfg?.ownDir, cfg?.kitDir]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!cfg || !status) return null;
  const save = (p: Partial<SurvivalCfg>) => update(p).catch((e) => { toastError(e); refresh(); });
  const chk = (k: "offline" | "powerSave" | "replicate", label: string, hint: string) => (
    <label className="flex cursor-pointer items-start gap-2">
      <input type="checkbox" className="mt-0.5 accent-[rgb(var(--pl-blue2))]" checked={cfg[k]} onChange={(e) => save({ [k]: e.target.checked })} />
      <span><span className="text-pl-text">{label}</span><span className="block text-2xs text-pl-dim">{hint}</span></span>
    </label>
  );
  const folderBtn = (title: string, set: (v: string) => void, key: "ownDir" | "kitDir") => (
    <button className="btn" title={tr("Выбрать папку", "Choose folder")} onClick={() => pickFolder(title).then((d) => { if (d) { set(d); save({ [key]: d }); } }).catch(toastError)}>
      <FolderOpen size={12} />
    </button>
  );

  return (
    <div className="panel" data-tour="survival-settings">
      <div className="panel-head gap-2">
        <span className="flex items-center gap-2"><GadsdenFlag size={12} /> {tr("Режим выживания", "Survival mode")}</span>
        <span className="ml-auto flex items-center gap-2 normal-case tracking-normal">
          {cfg.enabled && <button className="text-2xs text-pl-blue hover:underline" onClick={() => setPanel(true)}>{tr("статус набора", "kit status")}</button>}
          <Toggle on={cfg.enabled} onChange={(enabled) => save({ enabled })} title={tr("Режим выживания", "Survival mode")} />
        </span>
      </div>
      <div className="space-y-3 p-4 text-xs text-pl-mute">
        <p className="leading-5">{tr(
          "Argus работает без интернета: модели, Википедия и справочники на диске ПК и на телефонах. Проверки обновлений и Telegram выключаются, движок бережёт энергию.",
          "Argus works without the internet: models, Wikipedia and references on this PC and on your phones. Update checks and Telegram are off, the engine saves power.")}</p>

        <div>
          <div className="label mb-1.5">{tr("Уровень набора", "Kit level")} · <span className="normal-case tracking-normal">{tr("свободно", "free")} {bytes(status.freeBytes, en)}</span></div>
          <div className="flex flex-wrap gap-1">
            <button onClick={() => save({ level: "" })} className={clsx("h-7 rounded border px-2.5", cfg.level === "" ? "border-pl-blue bg-pl-blue2/25 text-pl-text" : "border-pl-line2/70 bg-pl-bg3 text-pl-mute hover:text-pl-text")}>
              {tr("Авто", "Auto")} ({levelName(status.fit)})
            </button>
            {LEVELS.map((l) => {
              const lv = status.levels.find((x) => x.id === l);
              return (
                <button key={l} onClick={() => save({ level: l })} title={lv && !lv.fits ? tr("не влезет на диск", "won't fit on the disk") : undefined}
                  className={clsx("h-7 rounded border px-2.5", cfg.level === l ? "border-pl-blue bg-pl-blue2/25 text-pl-text" : "border-pl-line2/70 bg-pl-bg3 text-pl-mute hover:text-pl-text", lv && !lv.fits && "opacity-50")}>
                  {levelName(l)} · {bytes(lv?.bytes ?? 0, en)}
                </button>
              );
            })}
            <button onClick={() => save({ level: "custom", ...(cfg.custom.length ? {} : { custom: presetIds(status.items, status.fit || "min", cfg.pictures) }) })}
              className={clsx("h-7 rounded border px-2.5", cfg.level === "custom" ? "border-pl-blue bg-pl-blue2/25 text-pl-text" : "border-pl-line2/70 bg-pl-bg3 text-pl-mute hover:text-pl-text")}>
              {tr("Свой набор", "Custom kit")}{cfg.level === "custom" ? ` · ${bytes(status.levels.find((x) => x.id === "custom")?.bytes ?? 0, en)}` : ""}
            </button>
          </div>
          {cfg.level !== "custom" && (
            <label className="mt-1.5 flex cursor-pointer items-center gap-2">
              <input type="checkbox" className="accent-[rgb(var(--pl-blue2))]" checked={cfg.pictures} onChange={(e) => save({ pictures: e.target.checked })} />
              <span>{tr("Википедия и Wikivoyage с картинками", "Wikipedia and Wikivoyage with images")}</span>
            </label>
          )}
          {cfg.level === "custom" && <CustomKit className="mt-2" />}
        </div>

        <div className="grid gap-2 sm:grid-cols-3">
          {chk("offline", tr("Офлайн", "Offline"), tr("без обновлений, Telegram и фоновой сети", "no updates, Telegram or background network"))}
          {chk("powerSave", tr("Энергосбережение", "Power saving"), tr("вдвое меньше потоков движка", "half the engine threads"))}
          {chk("replicate", tr("Копии на телефоны", "Copies on phones"), tr("маленькая модель + основные ZIM по USB", "small model + essential ZIM over USB"))}
        </div>

        <label className="block space-y-1">
          <span className="text-pl-dim">{tr("Своя модель — ссылка на .gguf или путь к файлу", "Own model — a .gguf URL or a file path")}</span>
          <input className={input} value={custom} placeholder="https://huggingface.co/…/model.Q4_K_M.gguf" onChange={(e) => setCustom(e.target.value)}
            onBlur={() => custom.trim() !== cfg.customModel && save({ customModel: custom.trim() })} />
        </label>
        <div className="space-y-1">
          <span className="text-pl-dim">{tr("Свои файлы — папка с PDF, которые нельзя распространять (ваши копии, уходят в экспорт)", "Own files — a folder of PDFs that can't be redistributed (your copies, included in the export)")}</span>
          <div className="flex gap-1.5">
            <input className={input} value={own} placeholder={en ? "D:\\Survival\\pdf" : "D:\\Выживание\\pdf"} onChange={(e) => setOwn(e.target.value)}
              onBlur={() => own.trim() !== cfg.ownDir && save({ ownDir: own.trim() })} />
            {folderBtn(tr("Папка «Свои файлы»", "“Own files” folder"), setOwn, "ownDir")}
          </div>
          {cfg.ownDir && <span className="block text-2xs text-pl-dim">{tr("файлов", "files")}: {status.ownFiles}</span>}
        </div>
        <div className="space-y-1">
          <span className="text-pl-dim">{tr("Папка набора", "Kit folder")}</span>
          <div className="flex gap-1.5">
            <input className={input} value={kit} placeholder={status.kitDir} onChange={(e) => setKit(e.target.value)}
              onBlur={() => kit.trim() !== cfg.kitDir && save({ kitDir: kit.trim() })} />
            {folderBtn(tr("Папка набора", "Kit folder"), setKit, "kitDir")}
          </div>
        </div>
        <p className="text-2xs text-pl-dim">{tr("Манифест", "Manifest")} v{status.manifestVersion} · {status.manifestUpdated}</p>
      </div>
    </div>
  );
}
