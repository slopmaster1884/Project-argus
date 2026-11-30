// «Режим выживания» (v2): bridge to survival.rs + a mock for the browser (npm run dev / screenshots).
// The manifest is the same file the app bundles (src-tauri/resources/survival-kit.json).
import { create } from "zustand";
import kitJson from "../../src-tauri/resources/survival-kit.json";
import { isTauri } from "./api";

export type Level = "min" | "std" | "max";
/** a preset level or «Свой набор» */
export type Choice = Level | "custom";
export const LEVELS: Level[] = ["min", "std", "max"];
/** «Стандарт» ZIM besides the essential ones: ids or variant groups (same list as survival.rs STD_ZIM) */
const STD_ZIM = ["wikivoyage_en", "wikipedia_ru"];
export const RESERVE = 2 * 2 ** 30;
type About = { ru?: string; en?: string };

export interface KitModel { id: string; name: string; repo: string; file: string; url: string; bytes: number | null; sha256: string | null; license: string | null; arch: string; params: string; minRamGb: number | null; tier: string; notes?: string | null; lang?: string; about?: About }
export interface KitZim { id: string; name: string; lang: string; file: string; url: string; bytes: number | null; sha256: string | null; license: string | null; category: string; essential: boolean; group?: string | null; variant?: "nopic" | "maxi" | null; about?: About }
export interface KitDoc { id: string; title: string; url: string; bytes: number | null; sha256: string | null; license: string | null; redistributable: boolean; notes?: string | null; lang?: string; about?: About }
export interface Manifest { version: number; updated: string; models: KitModel[]; zim: KitZim[]; docs: KitDoc[] }
export const MANIFEST = kitJson as unknown as Manifest;

export interface SurvivalCfg {
  /** level "custom" = «Свой набор»: `custom` holds the picked ids (one variant per group); `pictures` = levels take maxi wiki */
  enabled: boolean; level: "" | Choice; custom: string[]; pictures: boolean; offline: boolean; powerSave: boolean; replicate: boolean;
  customModel: string; ownDir: string; kitDir: string; tourDone: boolean;
}
export type ItemState = "ready" | "unverified" | "partial" | "missing" | "link";
export interface KitItem {
  id: string; kind: "model" | "zim" | "doc" | "custom"; name: string; url: string; rel: string; bytes: number;
  sha256: string | null; license: string | null; auto: boolean; tier: string; essential: boolean;
  lang: string; group: string; variant: "" | "nopic" | "maxi"; about: About;
  state: ItemState; have: number; error: string | null; levels: Choice[];
}
export interface LevelView { id: Choice; bytes: number; missing: number; fits: boolean }
export interface DlView { running: boolean; paused: boolean; task: "" | "download" | "export" | "import"; current: string | null; done: number; total: number; bps: number; error: string | null; errors: Record<string, string>; message: string | null }
export interface PhoneView { id: string; name: string; link: "usb" | "wifi"; freeBytes: number | null; needBytes: number; state: "ok" | "copying" | "pending" | "nospace" | "wifi" | "nokit" | "error"; detail: string; copied: number; total: number }
export interface SurvivalStatus {
  cfg: SurvivalCfg; offline: boolean; powerSave: boolean; kitDir: string; freeBytes: number; levels: LevelView[];
  fit: "" | Level; level: Choice; items: KitItem[]; readyBytes: number; needBytes: number; dl: DlView; phones: PhoneView[];
  phoneNeedBytes: number; ownFiles: number; manifestVersion: number; manifestUpdated: string;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

// ---------------------------------------------------------------- level maths (mirrors survival.rs)

type ItemBase = Pick<KitItem, "kind" | "auto" | "tier" | "essential" | "id" | "group" | "variant">;
/** the slot an item fills: its variant group, or its own id */
export const slot = (it: Pick<KitItem, "id" | "group">) => it.group || it.id;

/** Preset membership; inside a variant group a level takes nopic, or maxi with `pictures`. */
export function inLevel(it: ItemBase, l: Level, pictures = false): boolean {
  if (it.variant && (it.variant === "maxi") !== pictures) return false;
  switch (it.kind) {
    case "doc": return it.auto;
    case "custom": return true;
    case "model": return l === "min" ? it.tier === "small" : l === "std" ? it.tier === "medium" : true;
    case "zim": return l === "min" ? it.essential : l === "std" ? it.essential || STD_ZIM.includes(slot(it)) : true;
  }
  return false;
}

/** In the kit for `l` (a preset or «Свой набор»)? Mirrors survival.rs `selected`. */
export function selected(it: ItemBase, cfg: Pick<SurvivalCfg, "custom" | "pictures">, l: Choice): boolean {
  if (l === "custom") return it.kind === "custom" || (it.auto && cfg.custom.includes(it.id));
  return inLevel(it, l, cfg.pictures);
}

/** ids a preset puts into «Свой набор» (auto items only, one variant per group) */
export function presetIds(items: ItemBase[], l: Level, pictures = false): string[] {
  return items.filter((i) => i.auto && i.kind !== "custom" && inLevel(i, l, pictures)).map((i) => i.id);
}

/** What one phone gets from a selection: the smallest small model + the smaller picked variant of each essential ZIM. */
export function phoneNeedOf(items: Pick<KitItem, "kind" | "tier" | "essential" | "bytes" | "id" | "group">[], pick: (id: string) => boolean): { bytes: number; model: boolean; zims: number } {
  const sm = items.filter((i) => i.kind === "model" && i.tier === "small" && pick(i.id)).map((i) => i.bytes);
  const per = new Map<string, number>();
  for (const z of items.filter((i) => i.kind === "zim" && i.essential && pick(i.id))) per.set(slot(z), Math.min(per.get(slot(z)) ?? Infinity, z.bytes));
  const zb = [...per.values()].reduce((a, b) => a + b, 0);
  return { bytes: (sm.length ? Math.min(...sm) : 0) + zb, model: sm.length > 0, zims: per.size };
}

/** Biggest level whose missing bytes fit into `free` (minus 2 GB reserve); "" = not even «Минимум». */
export function fitLevel(missing: Record<Level, number>, free: number): "" | Level {
  const room = Math.max(0, free - RESERVE);
  for (const l of ["max", "std", "min"] as Level[]) if (missing[l] <= room) return l;
  return "";
}

export function manifestItems(m: Manifest = MANIFEST): Omit<KitItem, "state" | "have" | "error" | "levels">[] {
  const urlFile = (u: string) => (u.split(/[?#]/)[0].split("/").pop() ?? "").replace(/%20/g, "_");
  return [
    ...m.models.map((x) => ({ id: x.id, kind: "model" as const, name: x.name, url: x.url, rel: `models/${x.file}`, bytes: x.bytes ?? 0, sha256: x.sha256, license: x.license, auto: !!x.url, tier: x.tier, essential: false, lang: x.lang ?? "", group: "", variant: "" as const, about: x.about ?? {} })),
    ...m.zim.map((x) => ({ id: x.id, kind: "zim" as const, name: x.name, url: x.url, rel: `zim/${x.file}`, bytes: x.bytes ?? 0, sha256: x.sha256, license: x.license, auto: !!x.url, tier: "", essential: x.essential, lang: x.lang, group: x.group ?? "", variant: x.variant ?? ("" as const), about: x.about ?? {} })),
    ...m.docs.map((x) => {
      const f = urlFile(x.url);
      return { id: x.id, kind: "doc" as const, name: x.title, url: x.url, rel: `docs/${f.toLowerCase().endsWith(".pdf") ? f : `${x.id}.pdf`}`, bytes: x.bytes ?? 0, sha256: x.sha256, license: x.license, auto: x.redistributable && !!x.url, tier: "", essential: false, lang: x.lang ?? "", group: "", variant: "" as const, about: x.about ?? {} };
    }),
  ];
}

/** Phone copy: the smallest small-tier model + essential ZIM (smaller variant of each group). */
export function phoneNeed(m: Manifest = MANIFEST): number {
  return phoneNeedOf(manifestItems(m), () => true).bytes;
}

// ---------------------------------------------------------------- mock (browser)

// ?survival-custom: «Свой набор» with a sample pick (screenshots)
const mockCustom = !isTauri && typeof location !== "undefined" && location.search.includes("survival-custom");
const mockCfg: SurvivalCfg = {
  enabled: true, level: mockCustom ? "custom" : "",
  custom: mockCustom ? ["qwen3-4b-instruct-2507-abliterated", "qwen3-8b-abliterated-v2", "wikipedia_ru_maxi", "mdwiki_en_maxi", "ifixit_en", "wikivoyage_ru_nopic", "zimgit_post_disaster", "zimgit_water", "atp_3_50_21_survival", "atp_4_02_11_first_aid", "who_gdwq_4e_add3"] : [],
  pictures: false, offline: true, powerSave: true, replicate: true, customModel: "", ownDir: "", kitDir: "", tourDone: true };
const mockDl: DlView = { running: true, paused: false, task: "download", current: null, done: 0, total: 0, bps: 38_400_000, error: null, errors: {}, message: null };
let mockTick = Date.now();

function mockStatus(): SurvivalStatus {
  const free = 214 * 2 ** 30;
  const base = manifestItems();
  // demo: small model + medicine ZIMs done, the 8B model half way
  const ready = new Set(["qwen3-4b-instruct-2507-abliterated", "mdwiki_en_maxi", "wikivoyage_ru_nopic", "zimgit_post_disaster", "fm_21_76_survival", "tc_4_02_1_first_aid", "atp_3_50_21_survival"]);
  if (mockDl.running && !mockDl.paused) mockDl.done = Math.min(mockDl.total || 1, mockDl.done + (Date.now() - mockTick) * 38_400);
  mockTick = Date.now();
  const items: KitItem[] = base.map((b) => {
    const levels = ([...LEVELS, "custom"] as Choice[]).filter((l) => selected(b, mockCfg, l));
    let state: ItemState = !b.auto ? "link" : ready.has(b.id) ? "ready" : "missing";
    let have = state === "ready" ? b.bytes : 0;
    if (b.id === "qwen3-8b-abliterated-v2") { state = "partial"; have = Math.round(b.bytes * 0.46); }
    if (b.id === "wikipedia_ru_maxi") { state = "partial"; have = Math.round(b.bytes * 0.12); }
    return { ...b, state, have, error: null, levels };
  });
  const all: Choice[] = [...LEVELS, "custom"];
  const missing = Object.fromEntries(all.map((l) => [l, items.filter((i) => i.levels.includes(l) && i.auto).reduce((a, i) => a + (i.state === "ready" ? 0 : i.bytes - i.have), 0)])) as Record<Choice, number>;
  const fit = fitLevel(missing, free);
  const level: Choice = mockCfg.level || fit || "min";
  const inL = items.filter((i) => i.levels.includes(level) && i.auto);
  const needBytes = inL.reduce((a, i) => a + i.bytes, 0);
  const readyBytes = inL.reduce((a, i) => a + i.have, 0);
  if (!mockDl.total) { mockDl.total = needBytes; mockDl.done = readyBytes; }
  mockDl.current = mockDl.running ? "Qwen3 8B abliterated v2" : null;
  const pn = phoneNeed();
  return {
    cfg: { ...mockCfg }, offline: mockCfg.enabled && mockCfg.offline, powerSave: mockCfg.enabled && mockCfg.powerSave,
    kitDir: "C:\\ProgramData\\Argus\\models\\survival", freeBytes: free,
    levels: all.map((l) => ({ id: l, bytes: items.filter((i) => i.levels.includes(l) && i.auto).reduce((a, i) => a + i.bytes, 0), missing: missing[l], fits: missing[l] <= free - RESERVE })),
    fit, level, items, readyBytes, needBytes, dl: { ...mockDl }, phoneNeedBytes: pn, ownFiles: 3,
    phones: [
      { id: "R58M", name: "Galaxy Note10+", link: "usb", freeBytes: 41 * 2 ** 30, needBytes: pn, state: "ok", detail: "Копия на месте", copied: 4, total: 4 },
      { id: "LM-G", name: "LG G8", link: "usb", freeBytes: 2.1 * 2 ** 30, needBytes: pn, state: "nospace", detail: "Мало места: нужно 6.2 ГБ, свободно 2.1 ГБ", copied: 1, total: 4 },
      { id: "lan:192.168.1.41:50052", name: "Galaxy Tab A", link: "wifi", freeBytes: null, needBytes: pn, state: "wifi", detail: "Копия набора — только по USB-кабелю (по Wi-Fi пока нет)", copied: 0, total: 4 },
    ],
    manifestVersion: MANIFEST.version, manifestUpdated: MANIFEST.updated,
  };
}

// ---------------------------------------------------------------- API

export const survivalStatus = () => (isTauri ? invoke<SurvivalStatus>("survival_status") : Promise.resolve(mockStatus()));
export const survivalSet = (cfg: SurvivalCfg) =>
  isTauri ? invoke<SurvivalStatus>("survival_set", { cfg }) : (Object.assign(mockCfg, cfg), Promise.resolve(mockStatus()));
export const survivalDownload = (level?: Choice) =>
  isTauri ? invoke<void>("survival_download", { level: level ?? null }) : (mockDl.running = true, mockDl.paused = false, mockDl.task = "download", Promise.resolve());
export const survivalPause = () => (isTauri ? invoke<void>("survival_pause") : (mockDl.running = false, mockDl.paused = true, Promise.resolve()));
export const survivalExport = (dest: string) => (isTauri ? invoke<void>("survival_export", { dest }) : Promise.resolve());
export const survivalImport = (src: string) => (isTauri ? invoke<void>("survival_import", { src }) : Promise.resolve());
/** Native folder picker (null = cancelled / none available → the UI keeps its text field). */
export const pickFolder = (title?: string) =>
  isTauri ? invoke<string | null>("survival_pick_folder", { title: title ?? null }) : Promise.resolve<string | null>("E:\\");

export async function onSurvivalProgress(cb: (d: DlView) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<DlView>("survival-progress", (e) => cb(e.payload));
}

// ---------------------------------------------------------------- store

interface SurvivalStore {
  status: SurvivalStatus | null;
  panelOpen: boolean;
  tourOpen: boolean;
  setStatus: (s: SurvivalStatus) => void;
  setDl: (d: DlView) => void;
  setPanel: (o: boolean) => void;
  setTour: (o: boolean) => void;
  refresh: () => Promise<void>;
  /** saves a config patch; the first «on» opens the tutorial */
  update: (p: Partial<SurvivalCfg>) => Promise<void>;
}

export const useSurvival = create<SurvivalStore>((set, get) => ({
  status: null,
  // ?survival-tour in the URL: screenshots of the tutorial in mock mode
  tourOpen: !isTauri && typeof location !== "undefined" && location.search.includes("survival-tour"),
  // ?survival-panel: «Статус набора» open (screenshots)
  panelOpen: !isTauri && typeof location !== "undefined" && location.search.includes("survival-panel"),
  setStatus: (status) => set({ status }),
  setDl: (dl) => { const s = get().status; if (s) set({ status: { ...s, dl } }); },
  setPanel: (panelOpen) => set({ panelOpen }),
  setTour: (tourOpen) => set({ tourOpen }),
  refresh: async () => { try { set({ status: await survivalStatus() }); } catch { /* backend not ready */ } },
  update: async (p) => {
    const cur = get().status?.cfg ?? mockCfg;
    const next = { ...cur, ...p };
    const firstOn = !!p.enabled && !cur.enabled && !cur.tourDone;
    if (firstOn) next.tourDone = true;
    set({ status: await survivalSet(next) });
    if (firstOn) set({ tourOpen: true });
  },
}));

/** "18.6 ГБ" / "640 МБ" */
export function bytes(n: number, en = false): string {
  if (!n) return en ? "0 B" : "0 Б";
  const g = n / 2 ** 30;
  if (g >= 1) return `${g >= 100 ? g.toFixed(0) : g.toFixed(1)} ${en ? "GB" : "ГБ"}`;
  return `${Math.max(1, Math.round(n / 2 ** 20))} ${en ? "MB" : "МБ"}`;
}
