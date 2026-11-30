import { useEffect, useState } from "react";
import { AlertTriangle, BookOpen, Check, CloudOff, HardDrive, Smartphone, X } from "lucide-react";
import clsx from "clsx";
import GadsdenFlag from "./GadsdenFlag";
import CustomKit from "./CustomKit";
import { levelName } from "./SurvivalBadge";
import { LEVELS, bytes, presetIds, survivalDownload, useSurvival, type Choice } from "../../lib/survival";
import { tr, useLang } from "../../lib/i18n";
import { toastError } from "../../lib/errors";

const TOTAL = 4;

/** Shown once, the first time «Режим выживания» is switched on (FirstRun style). Motion: .anim-pop obeys «без анимаций». */
export default function SurvivalTour() {
  const en = useLang((s) => s.lang) === "en";
  const { status, setTour, update } = useSurvival();
  // ?survival-step=N (mock screenshots) opens on step N
  const [step, setStep] = useState(() => { const m = typeof location !== "undefined" ? location.search.match(/survival-step=(\d)/) : null; return m ? Math.min(TOTAL - 1, +m[1]) : 0; });
  const close = () => setTour(false);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") setTour(false); };
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  }, [setTour]);
  if (!status) return null;
  const chosen: Choice = status.cfg.level || status.fit || "min";
  const pick = (l: Choice) => {
    // «Свой»: start from what was picked before, or from the recommended level
    const p = l === "custom" && !status.cfg.custom.length ? { custom: presetIds(status.items, status.fit || "min", status.cfg.pictures) } : {};
    update({ level: l, ...p }).catch(toastError);
  };
  const start = () => { survivalDownload(chosen).catch(toastError); close(); useSurvival.getState().setPanel(true); };

  const levelDesc: Record<Choice, string> = {
    min: tr("модель 4B + основные ZIM (медицина, ремонт, после бедствий) + руководства", "4B model + essential ZIM (medicine, repair, post-disaster) + manuals"),
    std: tr("модель 8B + основные ZIM + Wikivoyage EN + Википедия RU без картинок", "8B model + essential ZIM + Wikivoyage EN + Russian Wikipedia (no pictures)"),
    max: tr("все модели вплоть до 30B-A3B + все ZIM, включая английскую Википедию", "every model up to 30B-A3B + every ZIM, English Wikipedia included"),
    custom: tr("выберите сами: каждая модель, библиотека и документ, вики с картинками или без", "pick yourself: every model, library and document, wikis with or without images"),
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60">
      <div role="dialog" aria-label={tr("Режим выживания", "Survival mode")}
        className="anim-pop flex max-h-[92vh] w-[640px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-pl-line2 bg-pl-bg1 shadow-2xl">
        <div className="flex h-9 shrink-0 items-center justify-between border-b border-pl-line bg-pl-bg2 px-3">
          <span className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.12em] text-pl-mute">
            <GadsdenFlag size={12} /> {tr("Режим выживания", "Survival mode")} · {step + 1} / {TOTAL}
          </span>
          <button onClick={close} title={tr("Закрыть", "Close")} className="text-pl-dim hover:text-pl-text"><X size={15} /></button>
        </div>
        <div className="flex shrink-0 gap-1 px-4 pt-3">{Array.from({ length: TOTAL }, (_, j) => <span key={j} className={clsx("h-1 flex-1 rounded-full", j <= step ? "bg-pl-blue" : "bg-pl-bg4")} />)}</div>

        <div className="min-h-0 flex-1 overflow-y-auto p-5 text-sm leading-6 text-pl-mute">
          {step === 0 && (
            <>
              <div className="flex items-center gap-4">
                <GadsdenFlag size={56} />
                <h2 className="text-lg font-medium text-pl-text">{tr("Argus без интернета", "Argus without the internet")}</h2>
              </div>
              <p className="mt-4">{tr(
                "В этом режиме Argus — автономная база знаний и ИИ. Модели, Википедия, медицинские и технические справочники лежат у вас на диске и на телефонах. Ответы, поиск и чтение статей работают, даже если сеть пропала надолго.",
                "In this mode Argus is a self-contained knowledge base and AI. Models, Wikipedia, medical and technical references live on your disk and your phones. Answers, search and reading keep working even when the network is gone for a long time.")}</p>
              <p className="mt-3 text-xs text-pl-dim">{tr("Набор скачивается один раз, пока интернет есть. Потом его можно скопировать на флешку или SD-карту.", "Download the kit once while you still have internet. Then copy it to a USB stick or SD card.")}</p>
            </>
          )}

          {step === 1 && (
            <>
              <h2 className="text-lg font-medium text-pl-text">{tr("Что скачается и сколько места", "What gets downloaded, how much space")}</h2>
              <p className="mt-1 flex items-center gap-1.5 text-xs"><HardDrive size={12} /> {tr("Свободно на ПК:", "Free on this PC:")} <b className="font-mono text-pl-text">{bytes(status.freeBytes, en)}</b>
                <span className="text-pl-dim">· {tr("подходит:", "fits:")} {levelName(status.fit)}</span></p>
              <div className="mt-3 grid gap-2">
                {([...LEVELS, "custom"] as Choice[]).map((l) => {
                  const lv = status.levels.find((x) => x.id === l);
                  return (
                    <button key={l} onClick={() => pick(l)}
                      className={clsx("flex items-start gap-3 rounded-lg border p-3 text-left", chosen === l ? "border-pl-blue bg-pl-blue2/15" : "border-pl-line2/70 bg-pl-bg2 hover:border-pl-line2", !lv?.fits && "opacity-60")}>
                      <span className={clsx("mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border", chosen === l ? "border-pl-blue bg-pl-blue text-white" : "border-pl-line2")}>{chosen === l && <Check size={10} />}</span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2 text-sm text-pl-text">{levelName(l)}
                          {status.fit === l && <span className="tag border border-pl-green/50 text-pl-green">{tr("рекомендуем", "recommended")}</span>}
                          <span className="ml-auto font-mono text-xs text-pl-mute">{bytes(lv?.bytes ?? 0, en)}</span></span>
                        <span className="block text-xs leading-5 text-pl-dim">{levelDesc[l]}</span>
                        {lv && !lv.fits && <span className="block text-2xs text-pl-orange">{tr("не влезет на диск ПК", "won't fit on this PC")}</span>}
                      </span>
                    </button>
                  );
                })}
              </div>
              <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-pl-mute">
                <input type="checkbox" className="accent-[rgb(var(--pl-blue2))]" checked={status.cfg.pictures} onChange={(e) => update({ pictures: e.target.checked }).catch(toastError)} />
                {tr("Википедия и Wikivoyage с картинками (в разы больше)", "Wikipedia and Wikivoyage with images (several times bigger)")}
              </label>
              {chosen === "custom" && <CustomKit className="mt-3" picturesToggle={false} />}
              {chosen !== "custom" && (
              <div className="mt-3 rounded-lg border border-pl-line/60 bg-pl-bg2/60 p-3 text-xs">
                <div className="flex items-center gap-1.5 text-pl-text"><Smartphone size={12} /> {tr("Телефоны", "Phones")}: {tr("маленькая модель + основные ZIM", "small model + essential ZIM")} · <span className="font-mono">{bytes(status.phoneNeedBytes, en)}</span></div>
                {status.phones.length === 0 && <div className="mt-1 text-pl-dim">{tr("Сейчас телефонов не видно — копия ляжет, когда подключите по USB.", "No phones right now — the copy goes over when you plug one in by USB.")}</div>}
                {status.phones.map((p) => {
                  const fits = p.freeBytes == null ? null : p.freeBytes >= p.needBytes;
                  return (
                    <div key={p.id} className="mt-1 flex items-center gap-2">
                      <span className="truncate text-pl-mute">{p.name}</span>
                      <span className={clsx("ml-auto shrink-0 font-mono", fits === null ? "text-pl-dim" : fits ? "text-pl-green" : "text-pl-orange")}>
                        {fits === null ? tr("только по USB", "USB only") : `${fits ? tr("влезет", "fits") : tr("не влезет", "won't fit")} · ${tr("свободно", "free")} ${bytes(p.freeBytes ?? 0, en)}`}
                      </span>
                    </div>
                  );
                })}
              </div>
              )}
            </>
          )}

          {step === 2 && (
            <>
              <h2 className="text-lg font-medium text-pl-text">{tr("Что отключится", "What gets turned off")}</h2>
              <ul className="mt-3 space-y-2">
                {[
                  [<CloudOff size={14} key="a" />, tr("Проверки обновлений — Argus не ходит на GitHub", "Update checks — Argus stops calling GitHub")],
                  [<CloudOff size={14} key="b" />, tr("Telegram-бот — ставится на паузу", "Telegram bot — paused")],
                  [<CloudOff size={14} key="c" />, tr("Фоновые обращения во внешнюю сеть. Локальная сеть, USB-ноды и веб-чат для телефонов работают", "Background calls to the outside network. Local network, USB nodes and the phone web chat keep working")],
                  [<HardDrive size={14} key="d" />, tr("Энергосбережение: движку вдвое меньше потоков процессора, ненужные ноды остаются «Свободна»", "Power saving: the engine gets half the CPU threads, unneeded nodes stay “Free”")],
                ].map(([ic, txt], i) => <li key={i} className="flex items-start gap-2"><span className="mt-1 text-pl-blue">{ic}</span><span>{txt as string}</span></li>)}
              </ul>
              <p className="mt-3 text-xs text-pl-dim">{tr("Всё это можно поменять в «Возможности» → «Режим выживания». «Докачать» набор можно в любой момент, когда сеть есть.", "Change any of this in Features → Survival mode. “Resume download” works whenever the network is back.")}</p>
            </>
          )}

          {step === 3 && (
            <>
              <h2 className="flex items-center gap-2 text-lg font-medium text-pl-text"><AlertTriangle size={18} className="text-pl-orange" /> {tr("Важно", "Important")}</h2>
              <div className="mt-3 space-y-3 rounded-lg border border-pl-orange/40 bg-pl-orange/10 p-3 text-pl-text">
                <p>{tr("Модели в наборе — без фильтров (abliterated). Они не отказываются отвечать, но уверенно ошибаются: путают цифры, дозировки, названия.",
                  "The kit models are unfiltered (abliterated). They don't refuse, but they are confidently wrong at times: numbers, doses, names get mixed up.")}</p>
                <p className="flex items-start gap-2"><BookOpen size={15} className="mt-1 shrink-0 text-pl-orange" />
                  <b>{tr("Цифры и дозировки ВСЕГДА сверяйте по статье из Библиотеки.", "ALWAYS check numbers and doses against the article in the Library.")}</b></p>
                <p className="text-xs text-pl-mute">{tr("Это не медицинский совет. При возможности обращайтесь к врачу или спасателям.", "This is not medical advice. Whenever you can, reach a doctor or rescue services.")}</p>
              </div>
            </>
          )}
        </div>

        <div className="flex items-center gap-2 border-t border-pl-line bg-pl-bg2 px-4 py-2.5">
          <button className="btn" onClick={close}>{tr("Позже", "Later")}</button>
          <button className="btn ml-auto" disabled={step === 0} onClick={() => setStep(step - 1)}>{tr("Назад", "Back")}</button>
          {step < TOTAL - 1
            ? <button className="btn-primary" onClick={() => setStep(step + 1)}>{tr("Далее", "Next")}</button>
            : <button className="btn-primary" onClick={start}>{tr("Понятно — скачать", "Got it — download")} ({levelName(chosen)})</button>}
        </div>
      </div>
    </div>
  );
}
