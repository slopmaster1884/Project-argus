// Thin bridge to the Rust side. Falls back to mock data when opened in a plain browser (npm run dev).
import type {
  ArticleRef, LibImage, ClusterNode, ClusterSnapshot, DiagReport, DiagStep, DiagVerdict, DiscoveredNode, DraftStatus, EngineView, HelperDelta, HelperReply, HelperView, ModelEntry, NodeRole, SplitEntry, SplitPlan,
  UpdateProgress, UpdateStatus,
} from "./types";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export const LLAMA_URL = "http://127.0.0.1:8080";

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

export async function onClusterUpdate(cb: (s: ClusterSnapshot) => void): Promise<() => void> {
  if (!isTauri) {
    cb(mockSnapshot());
    const t = setInterval(() => cb(mockSnapshot()), 1500);
    return () => clearInterval(t);
  }
  const { listen } = await import("@tauri-apps/api/event");
  cb(await tauriInvoke<ClusterSnapshot>("get_snapshot"));
  return listen<ClusterSnapshot>("cluster-update", (e) => cb(e.payload));
}

export async function onLlamaLog(cb: (line: string) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<string>("llama-log", (e) => cb(e.payload));
}

export async function onDownload(cb: (bytes: number) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<number>("llama-dl", (e) => cb(e.payload));
}

export async function onEngineState(cb: (e: EngineView) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<EngineView>("engine-state", (e) => cb(e.payload));
}

export interface Toast { kind: "info" | "warn" | "error" | "ok"; text: string }
export async function onToast(cb: (t: Toast) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<Toast>("argus-toast", (e) => cb(e.payload));
}

// ---- running generations: aborted with a clear reason when the engine dies or loses a node
/** Abort reason used when the engine (not the user) ended the request. */
export class EngineDownError extends Error {
  constructor(message: string) { super(message); this.name = "EngineDownError"; }
}
const generations = new Set<AbortController>();
export function trackGeneration(c: AbortController): () => void {
  generations.add(c);
  return () => { generations.delete(c); };
}
export function abortGenerations(reason: string) {
  for (const c of generations) { try { c.abort(new EngineDownError(reason)); } catch { c.abort(); } }
  generations.clear();
}
/** Human-readable Russian text for a failed chat request. */
export function chatErrorText(e: unknown, signal?: AbortSignal): string | null {
  const r = signal?.reason;
  if (r instanceof EngineDownError) return `Генерация прервана: ${r.message}`;
  if (e instanceof EngineDownError) return `Генерация прервана: ${e.message}`;
  const err = e as Error;
  if (err?.name === "AbortError") return null; // the user pressed Stop
  const m = String(err?.message ?? e);
  if (err instanceof TypeError || /Failed to fetch|NetworkError|Load failed|network error|ECONNREFUSED/i.test(m))
    return "Нет связи с движком (llama-server не отвечает) — возможно, он остановился. Подробности в журнале движка (Models).";
  return m;
}

// ---- self-update (0.3.1): every install starts from a user click
export async function onUpdateAvailable(cb: (s: UpdateStatus) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<UpdateStatus>("update-available", (e) => cb(e.payload));
}
export async function onUpdateProgress(cb: (p: UpdateProgress) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<UpdateProgress>("update-progress", (e) => cb(e.payload));
}
const mockUpdate = (): UpdateStatus => ({
  current: "0.4.0", installKind: "nsis", available: false, skipped: false, checkEnabled: true, checking: false,
  lastCheck: Math.floor(Date.now() / 1000), error: null, busy: false, phase: "", done: 0, total: 0, nodeServerError: "",
  latest: { version: "0.3.2", tag: "v0.3.2", name: "Argus 0.3.2", url: "https://github.com/slopmaster1884/Project-argus/releases",
    publishedAt: new Date().toISOString(), hasSums: true, asset: { name: "Argus-Setup.exe", url: "", size: 46_000_000 },
    notes: "## Что нового\n- Пример заметок к релизу\n- **markdown** поддерживается" },
});
export const updateStatus = () => (isTauri ? tauriInvoke<UpdateStatus>("update_status") : Promise.resolve(mockUpdate()));
export const checkUpdates = () => (isTauri ? tauriInvoke<UpdateStatus>("check_updates") : Promise.resolve(mockUpdate()));
export const setUpdateCheck = (enabled: boolean) => (isTauri ? tauriInvoke<void>("set_update_check", { enabled }) : Promise.resolve());
export const skipUpdateVersion = (version: string) => (isTauri ? tauriInvoke<void>("skip_update_version", { version }) : Promise.resolve());
/** "installing" (the app exits and the installer relaunches it) | "opened" (release page opened) */
export const installUpdate = () => (isTauri ? tauriInvoke<string>("install_update") : Promise.resolve("opened"));
export const updateUsbNode = (id: string) => (isTauri ? tauriInvoke<void>("update_usb_node", { id }) : Promise.resolve());
export const skipNodeUpdate = (version: string) => (isTauri ? tauriInvoke<void>("skip_node_update", { version }) : Promise.resolve());
export const wifiNodeUpdate = (id: string) => (isTauri ? tauriInvoke<string>("wifi_node_update", { id }) : Promise.resolve("Запрос отправлен (mock)"));

export const rescan = () => (isTauri ? tauriInvoke<void>("rescan") : Promise.resolve());
export const reconnectNode = (id: string) => (isTauri ? tauriInvoke<void>("reconnect_node", { id }) : Promise.resolve());
export const restartEngine = () => (isTauri ? tauriInvoke<string>("restart_engine") : Promise.resolve(LLAMA_URL));
/** `pin`: the node's beacon says `auth` (secured RPC) — 6 digits shown on the node. Error "PIN_REQUIRED: …" = ask for it. */
export const addDiscoveredNode = (id: string, pin?: string) =>
  isTauri ? tauriInvoke<string>("add_discovered_node", { id, pin: pin ?? null }) : (mockAddLan(id.replace(/^lan:/, ""), mock.found.find((d) => d.id === id)?.name), Promise.resolve(id));
export const setAutoAdd = (enabled: boolean) => (isTauri ? tauriInvoke<void>("set_auto_add", { enabled }) : (mock.autoAdd = enabled, Promise.resolve()));

export interface PlatformInfo { os: "windows" | "linux" | "macos"; shell: string; screen: boolean }
export const platformInfo = (): Promise<PlatformInfo> =>
  isTauri ? tauriInvoke<PlatformInfo>("platform_info") : Promise.resolve({ os: "windows", shell: "PowerShell", screen: true });

export interface StartOpts {
  ctx?: number; lan?: boolean; needMb?: number;
  draftMax?: number; cacheReuse?: number; keepLoaded?: boolean; gpuOnly?: boolean;
  /** 0.3.2: system prompt of the current chat, processed once right after load («Прогрев…») */
  warmupSystem?: string;
}

export async function startModel(m: ModelEntry, opts: StartOpts = {}) {
  if (!isTauri) {
    mock.engine = { status: "ready", alias: m.id, warmUntil: Date.now() + 6000 };
    if (opts.needMb) mock.needMb = opts.needMb;
    return LLAMA_URL;
  }
  return tauriInvoke<string>("start_model", { args: {
    hfRepo: m.hfRepo, hfFile: m.hfFile ?? null, ctx: opts.ctx ?? 8192, engine: "llama.cpp", alias: m.id, lan: !!opts.lan,
    needMb: opts.needMb ?? null, draftMax: opts.draftMax ?? null, gpuOnly: !!opts.gpuOnly,
    cacheReuse: opts.cacheReuse ?? null, keepLoaded: !!opts.keepLoaded,
    warmupSystem: opts.warmupSystem?.trim() ? opts.warmupSystem : null,
  } });
}

export const stopModel = () => (isTauri ? tauriInvoke<void>("stop_model") : (mock.engine = { status: "idle", alias: null, warmUntil: 0 }, Promise.resolve()));

// ---- 0.3.2: speed test, roles, split plan, «Помощник»
export const setNodeRole = (id: string, role: NodeRole) =>
  isTauri ? tauriInvoke<void>("set_node_role", { id, role }) : mockSetRole(id, role);
/** «Повторить тест» (USB nodes). Resolves with the new GB/s. */
export const rebenchNode = (id: string) =>
  isTauri ? tauriInvoke<number>("rebench_node", { id })
    : new Promise<number>((r) => setTimeout(() => { const g = +(6 + Math.random() * 14).toFixed(1); mock.bench[id] = g; r(g); }, 1800));
/** Split preview for a model of `needMb` (weights + context). With the model (its local / cached GGUF: real MoE
 *  expert counts) and gpuOnly the preview is exactly what start_model will run. */
export const planSplit = (needMb: number | null, o: { model?: ModelEntry | null; modelPath?: string | null; gpuOnly?: boolean } = {}) =>
  isTauri ? tauriInvoke<SplitPlan>("plan_split", {
    needMb, modelPath: o.modelPath ?? null, hfRepo: o.model?.hfRepo || null, hfFile: o.model?.hfFile ?? null, gpuOnly: o.gpuOnly ?? null,
  }) : Promise.resolve(mockPlanExtras(mockPlan(needMb)));
export const setRolesEnabled = (enabled: boolean) =>
  isTauri ? tauriInvoke<void>("set_roles_enabled", { enabled }) : (mock.rolesEnabled = enabled, Promise.resolve());
export const setHelperModel = (model: string) =>
  isTauri ? tauriInvoke<void>("set_helper_model", { model }) : mockSetHelperModel(model);
export const retryHelper = (id: string) =>
  isTauri ? tauriInvoke<void>("retry_helper", { id }) : (mock.helperSince[id] = Date.now(), Promise.resolve());

export interface HelperChatOpts {
  /** a specific helper (Параллельный тест); omitted = the least busy ready one */
  node?: string;
  maxTokens?: number;
  temperature?: number;
  /** pieces of the answer arrive as `helper-stream` events with this id */
  streamId?: string;
}
export const helperChat = (messages: ApiMessage[], o: HelperChatOpts = {}) =>
  isTauri ? tauriInvoke<HelperReply>("helper_chat", {
    node: o.node ?? null, messages: normalizeMessages(messages), maxTokens: o.maxTokens ?? null, streamId: o.streamId ?? null, temperature: o.temperature ?? null,
  }) : mockHelperChat(messages, o);
export const helperCancel = (streamId: string) =>
  isTauri ? tauriInvoke<void>("helper_cancel", { streamId }) : (mock.cancelled.add(streamId), Promise.resolve());

const mockStreamListeners = new Set<(d: HelperDelta) => void>();
/** `helper-stream`: {streamId, delta} pieces of a streaming helper answer. */
export async function onHelperStream(cb: (d: HelperDelta) => void): Promise<() => void> {
  if (!isTauri) { mockStreamListeners.add(cb); return () => { mockStreamListeners.delete(cb); }; }
  const { listen } = await import("@tauri-apps/api/event");
  return listen<HelperDelta>("helper-stream", (e) => cb(e.payload));
}

/** Ready helpers of a snapshot (only while «Роли» are on — the default since 0.4). */
export const readyHelpers = (s: ClusterSnapshot | null): HelperView[] => (s?.rolesEnabled ? s.helpers.filter((h) => h.ready) : []);

/** Removes Qwen3 `<think>…</think>` blocks. */
export function stripThink(t: string): string {
  let out = t;
  for (;;) {
    const a = out.indexOf("<think>");
    if (a < 0) break;
    const b = out.indexOf("</think>", a);
    if (b < 0) { out = out.slice(0, a); break; }
    out = out.slice(0, a) + out.slice(b + 8);
  }
  return out.trim();
}

// ---- 0.3.3 (eng-core commands): chat KV sessions, shareable bench results, draft toggle
/** Saves the engine's KV cache for this chat (fast resume later). Resolves with the saved file name; rejects when no engine. */
export const saveChatSession = (chatId: string) =>
  isTauri ? tauriInvoke<string>("save_chat_session", { chatId }) : Promise.resolve(`${chatId}.bin`);
/** Restores a saved KV cache for this chat; false when nothing was saved. */
export const restoreChatSession = (chatId: string) =>
  isTauri ? tauriInvoke<boolean>("restore_chat_session", { chatId }) : Promise.resolve(false);
/** Plain-text report of device speed tests (for «Поделиться результатами»). */
export const exportBenchResults = () =>
  isTauri ? tauriInvoke<string>("export_bench_results") : Promise.resolve(mockBenchReport());
/** «Ускорение черновиком»: speculative decoding on/off (Rust picks the draft by model family). */
export const setDraftEnabled = (enabled: boolean, path?: string | null) =>
  isTauri ? tauriInvoke<void>("set_draft_enabled", { enabled, path: path ?? null }) : (mock.draftEnabled = enabled, Promise.resolve());
/** Which draft Rust would use for this model (downloaded on the first launch when missing). */
export const getDraftStatus = (m?: ModelEntry | null) =>
  isTauri ? tauriInvoke<DraftStatus>("get_draft_status", { hfRepo: m?.hfRepo || null, hfFile: m?.hfFile ?? null, modelPath: null, alias: m?.id ?? null, mmproj: null })
    : Promise.resolve(mockDraftStatus(m));
function mockDraftStatus(m?: ModelEntry | null): DraftStatus {
  const n = `${m?.hfRepo ?? ""} ${m?.name ?? ""}`.toLowerCase();
  const d = m?.vision ? null : /qwen3/.test(n) && !/0\.6b/.test(n) ? ["Qwen3 0.6B", 364] as const
    : /llama-?3|hermes-?3/.test(n) && !/-1b/.test(n) ? ["Llama 3.2 1B", 770] as const : /gemma-?2-(9|27)b/.test(n) ? ["Gemma 2 2B", 1629] as const : null;
  return { enabled: !!mock.draftEnabled, name: d?.[0] ?? null, path: null, present: false, sizeMb: d?.[1] ?? 0,
    note: m && !d ? "для этой модели нет маленькой модели того же семейства" : null };
}

function mockBenchReport(): string {
  const s = mockSnapshot();
  const rows = [...s.gpus, ...s.nodes].map((n) =>
    `- ${n.name} (${n.kind}, ${n.transport}): ${n.benchGbps != null ? `${n.benchGbps.toFixed(1)} ГБ/с` : "не измерено"}${n.rttMs != null ? `, RTT ${n.rttMs} мс` : ""}, ${gbS(n.usableMb)} ГБ`);
  return [`## Argus ${s.appVersion} — результаты теста скорости (демо)`, ...rows].join("\n");
}
const gbS = (mb: number) => (mb / 1024).toFixed(1);

/** mock: 0.3.3 plan fields (CPU layers, MoE experts on phones, gpu-only). */
function mockPlanExtras(p: SplitPlan): SplitPlan {
  const gpuOnly = p.rpcIds.length === 0 && p.fits;
  return { ...p, gpuOnly, cpuLayers: gpuOnly ? 0 : 4, threads: 6, moe: null, draft: false, draftMb: 0 };
}
/** mock: temperatures (Note10+ runs hot). */
const MOCK_TEMP: Record<string, number> = { R52T1234: 36.5, R58N9ABC: 44.2, RZ8R40XYZ: 33.0 };

export const modelStatus = () => (isTauri ? tauriInvoke<boolean>("model_status") : Promise.resolve(true));

// ---- nodes / settings
export const addLanNode = (address: string, name?: string, pin?: string) =>
  isTauri ? tauriInvoke<string>("add_lan_node", { address, name: name ?? null, pin: pin ?? null }) : mockAddLan(address, name);
/** backend error asking for the node's PIN (secured RPC) */
export const isPinRequired = (e: unknown) => String(e).includes("PIN_REQUIRED");
export const removeLanNode = (id: string) =>
  isTauri ? tauriInvoke<void>("remove_lan_node", { id }) : (mock.lan = mock.lan.filter((n) => n.id !== id), Promise.resolve());
export const testLanNode = (address: string) =>
  isTauri ? tauriInvoke<string>("test_lan_node", { address }) : Promise.resolve("rpc v8.0.0 · 1 устр. · 5.8 / 7.6 GB свободно (демо)");
/** «Проверить связь»: subnet → beacon → TCP → HELLO, then a verdict with fix hints (netdiag.rs, ≤ ~6 s). */
export const diagnoseNode = (ip: string, port = 50052) =>
  isTauri ? tauriInvoke<DiagReport>("diagnose_node", { ip, port }) : mockDiagnose(ip, port);
export const setNodeWeight = (id: string, weight: number) =>
  isTauri ? tauriInvoke<void>("set_node_weight", { id, weight }) : (mock.weights[id] = weight, Promise.resolve());
export const setNodeEnabled = (id: string, enabled: boolean) =>
  isTauri ? tauriInvoke<void>("set_node_enabled", { id, enabled }) : (mock.disabled[id] = !enabled, Promise.resolve());
/** «USB-модем» for a USB phone (tether.rs); applied within a few seconds. */
export const setUsbTether = (id: string, enabled: boolean) =>
  isTauri ? tauriInvoke<void>("set_usb_tether", { id, enabled }) : (mock.tether[id] = enabled, Promise.resolve());
export const setKeepLoaded = (enabled: boolean) =>
  isTauri ? tauriInvoke<void>("set_keep_loaded", { enabled }) : Promise.resolve();
export const setFastStart = (enabled: boolean) =>
  isTauri ? tauriInvoke<void>("set_fast_start", { enabled }) : Promise.resolve();

/** Opens a URL in the default browser (Rust side: rundll32/cmd start). */
export async function openExternal(url: string) {
  if (isTauri) return tauriInvoke<void>("open_external", { target: url });
  window.open(url, "_blank", "noopener");
}

// ---- agent tools (Rust commands). Each returns text for the model; screenshot also returns an image.
export interface ToolOutput { text: string; image?: string; cards?: ArticleRef[] }

/** «Библиотека» tools: text for the model + article cards for the chat. */
async function libraryTool(name: string, args: Record<string, unknown>): Promise<ToolOutput> {
  if (name === "library_search" || name === "wiki_search") {
    const hits = await librarySearch(String(args.query ?? ""), args.lang ? String(args.lang) : undefined, 8);
    if (!hits.length) return { text: "в библиотеке ничего не найдено" };
    const text = hits.map((h, i) => `[${i + 1}] ${h.title} — book: ${h.book}, path: ${h.path}${h.snippet ? `\n    ${h.snippet}` : ""}`).join("\n")
      + "\n\nОткрой подходящую статью: library_open(book, path).";
    return { text, cards: hits.slice(0, 5).map((h) => ({ title: h.title, book: h.book, bookTitle: h.bookTitle, path: h.path, snippet: h.snippet, images: h.images })) };
  }
  const a = await libraryRead(String(args.book ?? ""), String(args.path ?? ""));
  const imgs = (a.images ?? []).slice(0, 4);
  const pics = imgs.length
    ? "\n\nКартинки статьи (если подходит — приложи одну в ответ отдельной строкой ![подпись](адрес), адрес ровно как здесь):\n"
      + imgs.map((im) => `- ![${im.caption || "рисунок"}](${im.lib || "argus-lib://" + im.path.replace(/^\/content\//, "")})`).join("\n")
    : "";
  return { text: `«${a.title}» (${a.bookTitle || a.book}, ${a.path})\n\n${a.text}${pics}`,
    cards: [{ title: a.title, book: a.book, bookTitle: a.bookTitle, path: a.path, snippet: a.text.replace(/\s+/g, " ").slice(0, 220), images: imgs }] };
}

export async function runTool(name: string, args: Record<string, unknown>): Promise<ToolOutput> {
  if (name.startsWith("library_") || name.startsWith("wiki_")) return libraryTool(name, args);
  if (!isTauri) return mockTool(name, args);
  switch (name) {
    case "run_command": {
      const r = await tauriInvoke<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>(
        "agent_run_command", { command: String(args.command ?? ""), cwd: (args.cwd as string) ?? null, timeoutSec: (args.timeout_sec as number) ?? null });
      return { text: `exit=${r.code ?? "?"}${r.timedOut ? " (таймаут)" : ""}\n--- stdout ---\n${r.stdout}${r.stderr ? `\n--- stderr ---\n${r.stderr}` : ""}` };
    }
    case "read_file": return { text: await tauriInvoke<string>("agent_read_file", { path: String(args.path ?? ""), maxBytes: null }) };
    case "write_file": return { text: await tauriInvoke<string>("agent_write_file", { path: String(args.path ?? ""), content: String(args.content ?? "") }) };
    case "list_dir": return { text: await tauriInvoke<string>("agent_list_dir", { path: String(args.path ?? ".") }) };
    case "open_url":
    case "open_app": await tauriInvoke<void>("open_external", { target: String(args.target ?? args.url ?? args.app ?? "") }); return { text: "открыто" };
    case "screenshot": {
      const s = await tauriInvoke<{ pngBase64: string; width: number; height: number; screenWidth: number; screenHeight: number }>("agent_screenshot", { maxWidth: 1280 });
      return { text: `скриншот ${s.width}x${s.height} (экран ${s.screenWidth}x${s.screenHeight}); координаты мыши — в пикселях этого изображения`,
               image: `data:image/png;base64,${s.pngBase64}` };
    }
    case "mouse_click":
      return { text: await tauriInvoke<string>("agent_mouse", { action: String(args.button === "right" ? "right_click" : args.double ? "double_click" : "click"), x: Number(args.x), y: Number(args.y) }) };
    case "mouse_move": return { text: await tauriInvoke<string>("agent_mouse", { action: "move", x: Number(args.x), y: Number(args.y) }) };
    case "type_text": return { text: await tauriInvoke<string>("agent_type_text", { text: String(args.text ?? "") }) };
    case "key_press": return { text: await tauriInvoke<string>("agent_key_press", { keys: String(args.keys ?? "") }) };
    case "search_files": {
      const hits = await ragSearch(String(args.query ?? ""), Number(args.k ?? 5));
      return { text: hits.length ? hits.map((h, i) => `[${i + 1}] ${h.source} (score ${h.score.toFixed(2)})\n${h.text}`).join("\n\n") : "ничего не найдено" };
    }
    case "wiki_search":
    case "wiki_read":
    case "library_search":
    case "library_open": return libraryTool(name, args);
    case "subtask": {
      const k = String(args.kind ?? "summarize");
      const kind: SubtaskKind = k === "translate" || k === "extract" ? k : "summarize";
      const r = await subtaskRun(kind, String(args.text ?? ""), args.lang ? String(args.lang) : undefined, args.instruction ? String(args.instruction) : undefined);
      const who = r.nodes.length ? `Помощник: ${r.nodes.join(", ")}` : "главная модель";
      return { text: `[выполнил: ${who}]\n${r.content}` };
    }
    default: throw new Error(`неизвестный инструмент: ${name}`);
  }
}

/** Resolves when llama-server's /health returns 200 (it returns 503 while loading weights).
 *  Rejects as soon as the engine process dies, instead of spinning until the timeout. */
export async function waitHealthy(timeoutMs = 60 * 60_000) {
  if (!isTauri) return new Promise<void>((r) => setTimeout(r, 1200)); // browser demo
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (!(await modelStatus())) throw new Error("Движок остановился при загрузке — причина в журнале движка ниже");
    try {
      const r = await fetch(`${LLAMA_URL}/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("Модель не загрузилась за 60 минут");
}

/** Is an engine already serving (kept loaded from a previous session)? Returns the model alias. */
export async function probeRunningEngine(): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const h = await fetch(`${LLAMA_URL}/health`);
    if (!h.ok) return null;
    const j = await (await fetch(`${LLAMA_URL}/v1/models`)).json();
    return j?.data?.[0]?.id ?? "argus";
  } catch { return null; }
}

/** llama-server /props: modalities.vision is true when an mmproj is loaded. */
export async function engineHasVision(): Promise<boolean> {
  if (!isTauri) return true;
  try { const j = await (await fetch(`${LLAMA_URL}/props`)).json(); return !!j?.modalities?.vision; } catch { return false; }
}

/** OpenAI-compatible streaming chat against llama-server. */
export interface ChatStats { tps: number; promptTps?: number; tokens: number; ttftMs?: number; final?: boolean }
export type ApiMessage = { role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string; name?: string };

/** Many chat templates (Mistral, Gemma, Llama 2…) throw "Conversation roles must alternate user/assistant".
 *  Make the history safe for any template: one system message first, no empty turns, no two user/assistant
 *  turns in a row (merged), and the first turn after system is a user turn. Tool turns are left as they are. */
export function normalizeMessages(input: ApiMessage[], foldSystem = false): ApiMessage[] {
  const isEmpty = (c: unknown) => c == null || (typeof c === "string" && !c.trim()) || (Array.isArray(c) && c.length === 0);
  const toParts = (c: unknown): unknown[] => Array.isArray(c) ? c : [{ type: "text", text: String(c ?? "") }];
  const join = (a: unknown, b: unknown): unknown =>
    typeof a === "string" && typeof b === "string" ? `${a}\n\n${b}` : [...toParts(a), ...toParts(b)];
  const sys: string[] = [];
  const out: ApiMessage[] = [];
  for (const m of input) {
    if (m.role === "system") { const t = typeof m.content === "string" ? m.content : JSON.stringify(m.content); if (t.trim()) sys.push(t); continue; }
    const plain = (m.role === "user" || m.role === "assistant") && !m.tool_calls && !m.tool_call_id;
    if (plain && isEmpty(m.content)) continue;
    const prev = out[out.length - 1];
    if (plain && prev && prev.role === m.role && !prev.tool_calls && !prev.tool_call_id) { prev.content = join(prev.content, m.content); continue; }
    out.push({ ...m });
  }
  while (out.length && out[0].role !== "user") out.shift();
  if (!sys.length) return out;
  const sysText = sys.join("\n\n");
  if (foldSystem) { // Gemma-style templates have no system role: put it at the top of the first user turn
    if (out.length) out[0] = { ...out[0], content: join(sysText, out[0].content) };
    else out.push({ role: "user", content: sysText });
    return out;
  }
  return [{ role: "system", content: sysText }, ...out];
}

/** True when the loaded model's chat template has no system role (Gemma and friends). */
export function templateLacksSystem(tpl: string): boolean {
  return !!tpl && (!/system/.test(tpl) || /System role not supported/i.test(tpl) || /start_of_turn/.test(tpl));
}
async function foldSystemFor(base: string): Promise<boolean> {
  try {
    const r = await fetch(`${base.replace(/\/+$/, "")}/props`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return false;
    const j = await r.json();
    return templateLacksSystem(String(j?.chat_template ?? ""));
  } catch { return false; }
}

export async function* streamChat(messages: ApiMessage[], signal?: AbortSignal, onStats?: (s: ChatStats) => void, maxTokens?: number, base: string = LLAMA_URL) {
  if (!isTauri) { // browser demo
    const demo = "RAID 5 раскладывает данные **полосами** по всем дискам, а в каждой полосе один блок отдаёт под чётность (XOR остальных).\n\n"
      + "- Умер один диск: его содержимое восстанавливается из остальных.\n- Умерли два: данные потеряны.\n- Полезный объём: (N − 1) дисков.\n\n"
      + "Например, 4 диска по 4 ТБ дают **12 ТБ** и переживают отказ любого одного.";
    let n = 0; for (const w of demo.split(/(?<= )/)) { if (signal?.aborted || (maxTokens && n >= maxTokens)) return; await new Promise((r) => setTimeout(r, 75)); n++; onStats?.({ tps: 7.4, promptTps: 41.2, tokens: n, ttftMs: 820 }); yield w; }
    return;
  }
  const fold = await foldSystemFor(base);
  const res = await fetch(`${base.replace(/\/+$/, "")}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: normalizeMessages(messages, fold), stream: true, timings_per_token: true, ...(maxTokens ? { max_tokens: maxTokens } : {}) }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`llama-server: HTTP ${res.status} ${await res.text().catch(() => "")}`);
  // a reader stuck on a dead socket must end as soon as the request is aborted
  signal?.addEventListener("abort", () => { res.body?.cancel(signal.reason).catch(() => {}); }, { once: true });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const l = line.trim();
      if (!l.startsWith("data:")) continue;
      const data = l.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const j = JSON.parse(data);
        const delta = j.choices?.[0]?.delta?.content;
        const t = j.timings;
        if (t && onStats) onStats({ tps: t.predicted_per_second ?? 0, promptTps: t.prompt_per_second,
          tokens: t.predicted_n ?? 0, ttftMs: t.prompt_ms, final: j.choices?.[0]?.finish_reason != null });
        if (delta) yield delta as string;
      } catch { /* partial line */ }
    }
  }
}

export interface Completion {
  content: string;
  toolCalls: { id: string; name: string; arguments: string }[];
  stats?: ChatStats;
}

/** Non-streaming call with OpenAI tools (agent mode). llama-server parses tool calls with --jinja. */
export async function chatWithTools(messages: ApiMessage[], tools: unknown[], signal?: AbortSignal): Promise<Completion> {
  if (!isTauri) return mockAgentTurn(messages);
  const t0 = performance.now();
  const res = await fetch(`${LLAMA_URL}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: normalizeMessages(messages, await foldSystemFor(LLAMA_URL)), tools, tool_choice: "auto", stream: false, parse_tool_calls: true }),
    signal,
  });
  if (!res.ok) throw new Error(`llama-server: HTTP ${res.status} ${await res.text().catch(() => "")}`);
  const j = await res.json();
  const msg = j.choices?.[0]?.message ?? {};
  const t = j.timings;
  return {
    content: msg.content ?? "",
    toolCalls: (msg.tool_calls ?? []).map((c: { id?: string; function: { name: string; arguments: string | object } }, i: number) => ({
      id: c.id ?? `call_${i}_${Date.now()}`, name: c.function.name,
      arguments: typeof c.function.arguments === "string" ? c.function.arguments : JSON.stringify(c.function.arguments),
    })),
    stats: t ? { tps: t.predicted_per_second ?? 0, promptTps: t.prompt_per_second, tokens: t.predicted_n ?? 0, ttftMs: t.prompt_ms ?? performance.now() - t0, final: true } : undefined,
  };
}

// ---------------------------------------------------------------- browser mocks

/** mock «Проверить связь»: the demo Raspberry Pi (.30) is issue #3 (beacon OK, ufw drops TCP), the Pixel (.77) is fine,
 *  *.99 = rpc-server not running, another /24 = different subnet, anything else = AP isolation. */
function mockDiagnose(ip: string, port: number): Promise<DiagReport> {
  const local = "192.168.1.10";
  const same = ip.split(".").slice(0, 3).join(".") === "192.168.1";
  const last = ip.split(".").pop();
  const verdict: DiagVerdict = !/^\d+\.\d+\.\d+\.\d+$/.test(ip) ? "unknown" : !same ? "different_subnet"
    : last === "30" ? "firewall_likely" : last === "77" ? "ok" : last === "99" ? "rpc_not_running" : "ap_isolation_likely";
  const beacon = verdict === "firewall_likely" || verdict === "ok" || verdict === "rpc_not_running";
  const tcp = verdict === "ok" ? "ok" : verdict === "rpc_not_running" ? "refused" : "timeout";
  const steps: DiagStep[] = [
    { id: "subnet", ok: same, skipped: false, ms: 0, code: same ? "same" : "different", arg: local, detail: `PC ${local} → node ${ip}` },
    { id: "beacon", ok: beacon, skipped: false, ms: 0, code: beacon ? "fresh" : "notSeen", arg: beacon ? "1" : null, detail: "" },
    { id: "tcp", ok: tcp === "ok", skipped: false, ms: tcp === "timeout" ? 3000 : 4, code: tcp,
      arg: null, detail: tcp === "refused" ? "Connection refused (os error 111)" : tcp === "timeout" ? "no answer in 3 s" : "" },
    { id: "hello", ok: tcp === "ok", skipped: tcp !== "ok", ms: tcp === "ok" ? 6 : 0, code: tcp === "ok" ? "ok" : "skipped", arg: tcp === "ok" ? "v8.0.0" : null, detail: "" },
  ];
  const hints: Record<DiagVerdict, DiagReport["hints"]> = {
    ok: [], firewall_likely: ["linuxScript", "linuxUfw", "linuxFirewalld", "windowsFirewall"], rpc_not_running: ["restartNode", "checkPort"],
    different_subnet: ["sameWifi", "guestNetwork", "checkIp"], ap_isolation_likely: ["apIsolation", "guestNetwork", "deviceOn", "pcFirewall"],
    version_mismatch: ["updateNode"], rpc_busy: ["busy"], unreachable: ["deviceOn", "checkIp", "sameWifi"],
    unknown: ["linuxScript", "windowsFirewall", "apIsolation", "restartNode"],
  };
  const report: DiagReport = { ip, port, localIp: local, steps, verdict, hints: hints[verdict], totalMs: steps.reduce((a, s) => a + s.ms, 0) };
  return new Promise((r) => setTimeout(() => r(report), 1200));
}

const mock = {
  found: [
    { id: "lan:192.168.1.77:50052", endpoint: "192.168.1.77:50052", name: "Pixel 7 (Wi-Fi)", ramMb: 7600, freeMb: 3900, variant: "i8mm", ageSec: 1, added: false, appVersion: "0.3", appVc: 4, outdated: true },
    { id: "lan:192.168.1.30:50052", endpoint: "192.168.1.30:50052", name: "raspberrypi 5", ramMb: 8000, freeMb: 7100, variant: "aarch64", ageSec: 0, added: false, appVersion: null, appVc: null, outdated: false },
  ] as DiscoveredNode[],
  autoAdd: false,
  lan: [] as ClusterNode[],
  weights: {} as Record<string, number>,
  disabled: {} as Record<string, boolean>,
  /** «USB-модем» per device (Note10+ demo: on, tethering not enabled on the phone) */
  tether: { R52T1234: true, R58N9ABC: false } as Record<string, boolean>,
  // 0.3.2
  roles: { R58N9ABC: "helper" } as Record<string, NodeRole>,
  bench: { R52T1234: 18.2, R58N9ABC: 9.1 } as Record<string, number>,
  rolesEnabled: true,
  draftEnabled: false,
  helperModel: "qwen3-0.6b",
  /** when a node got the «Помощник» role (drives the fake prepare → ready progression); 0 = long ago */
  helperSince: { R58N9ABC: 0 } as Record<string, number>,
  cancelled: new Set<string>(),
  needMb: 4900 as number | null,
  engine: { status: "idle", alias: null, warmUntil: 0 } as { status: "idle" | "ready"; alias: string | null; warmUntil: number },
};

const MOCK_HELPER_MODELS = [
  { id: "qwen3-0.6b", label: "Qwen3 0.6B · 0.4 ГБ · быстрый", sizeMb: 364 },
  { id: "qwen3-1.7b", label: "Qwen3 1.7B · 1.1 ГБ · умнее", sizeMb: 1007 },
  { id: "qwen3-4b-2507", label: "Qwen3 4B Instruct 2507 · 2.4 ГБ · для 8+ ГБ ОЗУ", sizeMb: 2265 },
];

function mockSetRole(id: string, role: NodeRole) {
  if (role === "helper" && !mock.rolesEnabled) return Promise.reject("Роль «Помощник» доступна, когда включены «Роли» (Кластер)");
  if (role === "auto") delete mock.roles[id]; else mock.roles[id] = role;
  if (role === "helper") mock.helperSince[id] = Date.now();
  return Promise.resolve();
}

function mockSetHelperModel(model: string) {
  const m = model.trim();
  const custom = m.split("/").filter(Boolean);
  if (!MOCK_HELPER_MODELS.some((x) => x.id === m) && !(custom.length >= 3 && m.toLowerCase().endsWith(".gguf")))
    return Promise.reject("Укажите модель из списка или путь вида owner/repo/Файл-Q4_0.gguf");
  mock.helperModel = m;
  for (const id of Object.keys(mock.roles)) if (mock.roles[id] === "helper") mock.helperSince[id] = Date.now();
  return Promise.resolve();
}

const mockHelperLabel = () => MOCK_HELPER_MODELS.find((x) => x.id === mock.helperModel)?.label.split(" · ")[0] ?? mock.helperModel.split("/").pop()!.replace(/\.gguf$/i, "");

function mockHelperView(n: ClusterNode): HelperView {
  const t = mock.helperSince[n.id] ? (Date.now() - mock.helperSince[n.id]) / 1000 : 999;
  const base = { id: n.id, name: n.name, model: mockHelperLabel(), pct: null as number | null, ready: false };
  if (t < 4) return { ...base, state: "pc-download", detail: "Качаю модель на ПК", pct: Math.round((t / 4) * 100) };
  if (t < 8) return { ...base, state: "node-download", detail: "Передаю модель на ноду", pct: Math.round(((t - 4) / 4) * 100) };
  if (t < 10) return { ...base, state: "loading", detail: "Загружает модель в память" };
  return { ...base, state: "ready", detail: "Готов", ready: true };
}

/** Same rules as split.rs, simplified: helpers/free never hold layers, GPU + forced first, then fastest «Авто». */
function mockPlan(needMb: number | null, snap?: { gpus: ClusterNode[]; nodes: ClusterNode[] }): SplitPlan {
  const s = snap ?? mockNodes();
  const role = (n: ClusterNode): NodeRole => (n.role === "helper" && !mock.rolesEnabled ? "auto" : n.role);
  const cand = s.nodes.filter((n) => n.stage === "connected" && n.enabled && n.endpoint && role(n) !== "free" && role(n) !== "helper");
  const gpus = s.gpus.filter((g) => g.enabled && g.device);
  let chosen = cand.filter((n) => role(n) === "model");
  if (needMb) {
    let have = gpus.reduce((a, g) => a + g.usableMb, 0) + chosen.reduce((a, n) => a + n.usableMb, 0);
    for (const n of cand.filter((x) => role(x) === "auto").sort((a, b) => b.speed - a.speed)) {
      if (have >= needMb) break;
      chosen.push(n); have += n.usableMb;
    }
  } else chosen = cand;
  chosen = cand.filter((n) => chosen.includes(n)); // keep --rpc order
  const devs = [...chosen.map((n, i) => ({ n, device: `RPC${i}` })), ...gpus.map((g) => ({ n: g, device: g.device! }))];
  const total = devs.reduce((a, d) => a + d.n.usableMb, 0);
  const need = needMb ?? total * 0.6;
  const fits = !needMb || needMb <= total;
  const amt = new Map<string, number>();
  let left = need;
  for (const d of [...devs].sort((a, b) => b.n.speed - a.n.speed)) { const take = Math.min(d.n.usableMb, Math.max(0, left)); amt.set(d.n.id, take); left -= take; }
  for (const d of devs) if (!amt.get(d.n.id) && d.n.transport !== "local") amt.set(d.n.id, need * 0.04);
  const sum = [...amt.values()].reduce((a, x) => a + x, 0) || 1;
  const entries: SplitEntry[] = devs.map((d) => ({ id: d.n.id, device: d.device, name: d.n.name, share: (amt.get(d.n.id) ?? 0) / sum }));
  let ms = 0;
  for (const d of devs) { ms += ((amt.get(d.n.id) ?? 0) / 1024 / d.n.speed) * 1000; if (d.n.transport !== "local") ms += 4 * (d.n.rttMs ?? 2); }
  const freeIds = cand.filter((n) => !chosen.includes(n)).map((n) => n.id);
  return { entries, rpcIds: chosen.map((n) => n.id), freeIds, estTps: needMb && fits && ms > 0 ? 1000 / ms : null, fits, needMb };
}

function mockHelperChat(messages: ApiMessage[], o: HelperChatOpts): Promise<HelperReply> {
  if (!mock.rolesEnabled) return Promise.reject("Роли выключены (Кластер → «Роли»)");
  const { nodes } = mockNodes();
  const ready = nodes.filter((n) => n.helper?.ready);
  const n = o.node ? ready.find((x) => x.id === o.node) : ready[0];
  if (!n) return Promise.reject("Нет готового Помощника");
  const sys = String(messages.find((m) => m.role === "system")?.content ?? "");
  const text = /назван/i.test(sys) ? "Распределение слоёв по USB"
    : /сводк|кратко/i.test(sys) ? "- Обсуждали, как слои модели делятся между видеокартой и телефоном.\n- Токен проходит кабель дважды, канал не перегружен.\n- Для подключения нужен OpenAI-совместимый клиент на 127.0.0.1:8080."
    : `Это ответ Помощника «${n.name}». Маленькая модель отвечает быстро, но проще: для заголовков, сводок и черновиков этого хватает, а сложные вопросы лучше оставить основной модели.`;
  const tps = n.id === "R58N9ABC" ? 21.4 : 14.8;
  const words = text.split(/(?<= )/);
  const t0 = Date.now();
  return new Promise((resolve) => {
    let i = 0;
    const tick = () => {
      const stop = o.streamId && mock.cancelled.has(o.streamId);
      if (i >= words.length || stop) {
        if (o.streamId) mock.cancelled.delete(o.streamId);
        resolve({ content: words.slice(0, i).join("").trim(), node: n.id, nodeName: n.name, model: mockHelperLabel(), tps, tokens: i, ms: Date.now() - t0 });
        return;
      }
      if (o.streamId) mockStreamListeners.forEach((cb) => cb({ streamId: o.streamId!, delta: words[i] }));
      i++;
      setTimeout(tick, 1000 / tps);
    };
    setTimeout(tick, 250);
  });
}

const base = (o: Partial<ClusterNode> & Pick<ClusterNode, "id" | "name" | "kind">): ClusterNode => ({
  stage: "connected", transport: "usb", endpoint: null, totalMb: 0, availableMb: 0, usableMb: 0, loadPct: 0, error: null,
  weight: 1, enabled: true, device: null, version: null, rpcDevices: 1, integrated: false,
  attempts: 0, retryIn: null, variant: null, beacon: false, inEngine: false,
  appVc: null, appVersion: null, updateAvailable: null, updateSkipped: false,
  benchGbps: null, rttMs: null, speed: 4, speedMeasured: false, role: "auto", assigned: "", helper: null, ...o,
});

/** fills the 0.3.2 speed/role fields the way state.rs does */
function mockSpeed(n: ClusterNode, est: number): ClusterNode {
  const b = mock.bench[n.id] ?? n.benchGbps ?? null;
  return { ...n, benchGbps: b, speedMeasured: b != null, speed: (b ?? est) * n.weight,
    role: n.transport === "local" ? "auto" : mock.roles[n.id] ?? "auto" };
}

function mockAddLan(address: string, name?: string) {
  const [host, port = "50052"] = address.split(":");
  const id = `lan:${host}:${port}`;
  if (!mock.lan.some((n) => n.id === id))
    mock.lan.push(base({ id, name: name || host, kind: "lan", transport: "lan", endpoint: `${host}:${port}`, totalMb: 7800, availableMb: 6100,
      usableMb: 4880, version: "rpc v8.0.0" }));
  return Promise.resolve(id);
}

let jit = 0;
function mockNodes() {
  const j = () => Math.round(Math.abs(Math.sin(jit++ * 1.7)) * 30);
  const w = (id: string, d: number) => mock.weights[id] ?? d;
  const en = (id: string) => !mock.disabled[id];
  const gpus = [
    mockSpeed(base({ id: "gpu:Vulkan0", name: "GeForce GTX 960", kind: "gpu", transport: "local", device: "Vulkan0", totalMb: 4096, availableMb: 3500,
      usableMb: 3584, loadPct: 20 + j(), weight: w("gpu:Vulkan0", 1), enabled: en("gpu:Vulkan0") }), 60),
  ];
  const tab = mockSpeed(base({ id: "R52T1234", name: "Galaxy S20", kind: "phone", endpoint: "127.0.0.1:50052", totalMb: 8192,
    availableMb: 4100, usableMb: 2800, loadPct: 10 + j(), version: "0.4.0 (8)", appVc: 8, rttMs: 1.8, weight: w("R52T1234", 1), enabled: en("R52T1234") }), 4);
  const note = mockSpeed(base({ id: "R58N9ABC", name: "Galaxy Note10+", kind: "phone", endpoint: "127.0.0.1:50053", totalMb: 12288,
    availableMb: 7400, usableMb: 5600, loadPct: 6 + j() / 2, version: "0.4.0 (8)", appVc: 8, rttMs: 2.1, weight: w("R58N9ABC", 1), enabled: en("R58N9ABC") }), 4);
  const a52 = mockSpeed(base({ id: "RZ8R40XYZ", name: "Galaxy A52", kind: "phone", endpoint: "127.0.0.1:50054", totalMb: 6144,
    availableMb: 3900, usableMb: 3000, loadPct: 3 + j() / 4, version: "0.3 (4)", appVc: 4, updateAvailable: "0.4.0 (8)", rttMs: 2.6, weight: w("RZ8R40XYZ", 1), enabled: en("RZ8R40XYZ") }), 4);
  const lan = mock.lan.map((n) => mockSpeed({ ...n, weight: w(n.id, 1), enabled: en(n.id), loadPct: 5 + j() / 3, rttMs: 6.5 }, 4));
  const nodes = [tab, note, a52, ...lan];
  for (const n of nodes) { n.tempC = MOCK_TEMP[n.id] ?? null; n.throttled = (n.tempC ?? 0) >= 43; }
  for (const n of nodes) {
    if (n.transport === "lan") { n.link = "wifi"; continue; }
    n.tether = !!mock.tether[n.id];
    // demo: Galaxy S20 has USB tethering on, the others don't
    n.link = n.tether && n.id === "R52T1234" ? "tether" : "usb";
    if (n.link === "tether") n.endpoint = "192.168.42.129:50052";
    n.tetherHint = n.tether && n.link !== "tether" ? "Включи на телефоне: Настройки → Подключения → Мобильная точка доступа → USB-модем" : null;
  }
  for (const n of nodes) n.helper = mock.rolesEnabled && n.role === "helper" && n.stage === "connected" ? mockHelperView(n) : null;
  return { gpus, nodes, j };
}

function mockSnapshot(): ClusterSnapshot {
  const { gpus, nodes: raw, j } = mockNodes();
  const plan = mockPlan(mock.needMb, { gpus, nodes: raw });
  const nodes = raw.map((n) => ({ ...n, inEngine: mock.engine.status === "ready" && plan.rpcIds.includes(n.id),
    assigned: (!n.enabled || n.stage !== "connected" ? "off" : n.role === "helper" && mock.rolesEnabled ? "helper" : plan.rpcIds.includes(n.id) ? "model" : "free") as ClusterNode["assigned"] }));
  const g = gpus.filter((x) => x.enabled);
  const host = base({ id: "host", name: g.length === 1 ? g[0].name : `${g.length} × GPU`, kind: "gpu", transport: "local",
    totalMb: g.reduce((a, x) => a + x.totalMb, 0), availableMb: g.reduce((a, x) => a + x.availableMb, 0),
    usableMb: g.reduce((a, x) => a + x.usableMb, 0), loadPct: gpus[0].loadPct });
  const act = nodes.filter((n) => n.enabled && n.stage === "connected");
  const helpers = nodes.map((n) => n.helper).filter((h): h is HelperView => !!h);
  const running = mock.engine.status === "ready";
  return { host, gpus, nodes, totalMb: host.totalMb + act.reduce((a, n) => a + n.totalMb, 0),
    usableMb: host.usableMb + act.reduce((a, n) => a + n.usableMb, 0),
    rpcServers: plan.rpcIds.map((id) => nodes.find((n) => n.id === id)!.endpoint!), split: plan.entries,
    fastStart: true, bundledNodeVersion: "0.4.0 (8)", appVersion: "0.4.0", bundledNodeVc: 8,
    discovered: mock.found.map((d) => ({ ...d, added: mock.lan.some((n) => n.id === d.id) })), autoAddDiscovered: mock.autoAdd,
    beaconError: "", adbOk: true, platform: "windows",
    engine: { status: mock.engine.status, reason: null, alias: mock.engine.alias, nodes: running ? plan.rpcIds.map((id) => nodes.find((n) => n.id === id)!.name) : [],
      pendingRestart: false, newNodes: false, canRestart: running, warming: running && Date.now() < mock.engine.warmUntil },
    needMb: mock.needMb, freeNodes: plan.freeIds, estTps: plan.estTps, fits: plan.fits,
    rolesEnabled: mock.rolesEnabled, draftEnabled: mock.draftEnabled, helperModel: mock.helperModel, helperModels: MOCK_HELPER_MODELS, helpers };
}

let mockStep = 0;
function mockAgentTurn(messages: ApiMessage[]): Promise<Completion> {
  const last = messages[messages.length - 1];
  return new Promise((r) => setTimeout(() => {
    if (last.role === "user") { mockStep = 0; }
    mockStep++;
    const sys = String(messages.find((m) => m.role === "system")?.content ?? "");
    if (/«Командир»|«Commander»/.test(sys)) { // demo: library first, then a calm answer with a reference
      if (mockStep === 1) r({ content: "Сначала посмотрю в библиотеке.", toolCalls: [{ id: "c1", name: "library_search", arguments: JSON.stringify({ query: "очистка воды", lang: "ru" }) }] });
      else if (mockStep === 2) r({ content: "Открою пошаговую инструкцию.", toolCalls: [{ id: "c2", name: "library_open", arguments: JSON.stringify({ book: "wikihow_ru_maxi", path: "/content/wikihow_ru_maxi/A/Как_очистить_воду_в_походе" }) }] });
      else r({ content: "Спокойно, по шагам:\n\n1. Дайте воде отстояться и процедите через чистую ткань [2].\n2. Если есть уголь и песок — соберите фильтр слоями, как на схеме:\n\n![Самодельный фильтр: ткань, уголь, песок, гравий](argus-lib://wikihow_ru_maxi/I/Filter_layers.png)\n\n3. Прокипятите — фильтр не убивает микробы, кипячение надёжнее всего [1].\n4. Храните в чистой закрытой посуде [2].\n\nЕсли используете таблетки для обеззараживания — дозировку берите только из инструкции к средству и сверьте со статьёй [1].", toolCalls: [] });
      return;
    }
    if (mockStep === 1) r({ content: "Посмотрю, что лежит в домашней папке.", toolCalls: [{ id: "c1", name: "list_dir", arguments: JSON.stringify({ path: "~" }) }] });
    else if (mockStep === 2) r({ content: "", toolCalls: [{ id: "c2", name: "run_command", arguments: JSON.stringify({ command: "Get-ChildItem ~\\Desktop | Measure-Object", cwd: "~" }) }] });
    else r({ content: "Готово: на рабочем столе 14 файлов, в домашней папке — Documents, Downloads, Desktop.", toolCalls: [] });
  }, 700));
}

function mockTool(name: string, args: Record<string, unknown>): Promise<ToolOutput> {
  const out: Record<string, string> = {
    list_dir: `C:\\Users\\demo\n[DIR]  Desktop\n[DIR]  Documents\n[DIR]  Downloads\n       notes.txt  (812 B)`,
    run_command: "exit=0\n--- stdout ---\nCount    : 14",
  };
  return Promise.resolve({ text: out[name] ?? `демо: ${name} ${JSON.stringify(args)}` });
}

// ---- 0.4: voice / phone services / optional commands from other modules
/** whisper.cpp transcription of a 16 kHz mono WAV (base64); base = whisper server URL, else a phone's whisper via adb forward */
export const transcribe = (wavB64: string, base?: string) =>
  isTauri ? tauriInvoke<string>("transcribe", { wavB64, base: base || null }) : Promise.resolve("(демо) распознанный текст");
/** pc_port: USB = forwarded PC port, Wi-Fi = port on the phone; base = URL the PC uses; state also "unreachable" (Wi-Fi) */
export interface NodeService { device: string; service: string; pc_port: number; state: string; base: string; transport: "usb" | "tether" | "wifi" }
export const nodesvcList = () => (isTauri ? tauriInvoke<NodeService[]>("nodesvc_list") : Promise.resolve([] as NodeService[]));
// «Голос» / «Библиотека» on a node (roles_extra.rs, Argus Node 0.3.3+)
export type VoiceModelId = "tiny" | "base" | "small";
export interface NodeRoleReport { state?: string; pct?: number; model?: string; zim?: string; error?: string; import_pct?: number }
export interface NodeRolesView {
  voice: boolean; voiceModel: VoiceModelId; voiceThreads: number; library: boolean;
  models: { id: VoiceModelId; label: string; sizeMb: number }[];
  downloadPct: number | null; downloadError: string | null; modelOnPc: boolean;
  node: { voice?: NodeRoleReport; library?: NodeRoleReport; embeddings?: NodeRoleReport } | null; note: string;
  /** 0.4 «Поиск» (embeddings for «Знания»); offered only when the node reports it (Argus Node 0.4+) */
  search?: boolean; searchSupported?: boolean; searchModelOnPc?: boolean; searchDownloadPct?: number | null; searchDownloadError?: string | null;
}
const mockRoles: NodeRolesView = {
  voice: false, voiceModel: "base", voiceThreads: 0, library: false, downloadPct: null, downloadError: null, modelOnPc: false, node: null, note: "",
  search: false, searchSupported: true, searchModelOnPc: true, searchDownloadPct: null, searchDownloadError: null,
  models: [{ id: "tiny", label: "tiny · 75 МБ · самый быстрый", sizeMb: 75 }, { id: "base", label: "base · 142 МБ · баланс", sizeMb: 142 }, { id: "small", label: "small · 466 МБ · точнее, медленнее", sizeMb: 466 }],
};
export const nodeRolesGet = (id: string) => (isTauri ? tauriInvoke<NodeRolesView>("node_roles_get", { id }) : Promise.resolve(mockRoles));
/** threads: whisper -t on the phone, 0 = the node decides; undefined = keep */
export const setNodeVoice = (id: string, enabled: boolean, model?: VoiceModelId, threads?: number) =>
  (isTauri ? tauriInvoke<void>("set_node_voice", { id, enabled, model: model ?? null, threads: threads ?? null }) : Promise.resolve());
export const setNodeLibrary = (id: string, enabled: boolean) => (isTauri ? tauriInvoke<void>("set_node_library", { id, enabled }) : Promise.resolve());
export const setNodeSearch = (id: string, enabled: boolean) =>
  (isTauri ? tauriInvoke<void>("set_node_search", { id, enabled }) : (mockRoles.search = enabled, Promise.resolve()));
/** invoke a command that may not exist in this build: resolves null instead of throwing */
export async function invokeOptional<T>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  if (!isTauri) return null;
  try { return await tauriInvoke<T>(cmd, args); } catch (e) { console.warn(`${cmd}:`, e); return null; }
}

// ---------------------------------------------------------------- «Возможности» (features.rs)
import type { FeaturesConfig as _FeaturesConfig, FeaturesView as _FeaturesView, RouteTarget as _RouteTarget } from "./types";

export async function featuresGet(): Promise<_FeaturesView | null> {
  if (!isTauri) return null;
  return tauriInvoke<_FeaturesView>("features_get");
}

export async function featuresSet(features: _FeaturesConfig): Promise<_FeaturesView | null> {
  if (!isTauri) return null;
  return tauriInvoke<_FeaturesView>("features_set", { features });
}

/** cluster model or a ready «Помощник» for a simple prompt (when routing.simpleToHelper is on) */
export async function routeTarget(prompt: string, hasAttachments = false): Promise<_RouteTarget> {
  if (!isTauri) return { base: LLAMA_URL, model: "argus", kind: "main" };
  return tauriInvoke<_RouteTarget>("route_target", { prompt, hasAttachments });
}

// ---- 0.4 agent subtasks (helper.rs subtask_run): a ready Помощник node, else the main model ----
export type SubtaskKind = "summarize" | "translate" | "extract";
export interface SubtaskReply { content: string; by: "helper" | "main"; nodes: string[] }
export async function subtaskRun(kind: SubtaskKind, text: string, lang?: string, instruction?: string): Promise<SubtaskReply> {
  if (isTauri) return tauriInvoke<SubtaskReply>("subtask_run", { kind, text, lang: lang ?? null, instruction: instruction ?? null });
  return { content: `(демо) ${kind}: ${text.slice(0, 120)}`, by: "main", nodes: [] };
}

// ---- «Очередь» и «Знания» (queue.rs / rag.rs / kiwix.rs) ----
export type QueueKind = "translate" | "summarize" | "custom";
export interface QueueJob {
  id: string; kind: QueueKind; prompt: string; lang: string; inDir: string; outDir: string; startAt: number | null;
  status: "pending" | "running" | "done" | "error"; progress: number; message: string; doneFiles: string[]; totalFiles: number;
  current: string | null; errors: string[]; created: number;
  /** 0.4: "auto" = a ready Помощник first, the main model as fallback; "main" = main model only ("" = old job = main) */
  route?: QueueRoute; doneBy?: string[];
}
export type QueueRoute = "auto" | "main" | "";
export interface QueueState { running: boolean; jobs: QueueJob[] }
export interface NewQueueJob { kind: QueueKind; prompt: string; lang: string; inDir: string; outDir: string; startAt: number | null; route?: QueueRoute }
const noTauri = () => Promise.reject(new Error("Доступно только в приложении"));
export const queueList = () => (isTauri ? tauriInvoke<QueueState>("queue_list") : Promise.resolve({ running: false, jobs: [] }));
export const queueAdd = (job: NewQueueJob) => (isTauri ? tauriInvoke<QueueState>("queue_add", { job }) : noTauri());
export const queueRemove = (id: string) => (isTauri ? tauriInvoke<QueueState>("queue_remove", { id }) : noTauri());
export const queueStart = () => (isTauri ? tauriInvoke<QueueState>("queue_start") : noTauri());
export const queuePause = () => (isTauri ? tauriInvoke<QueueState>("queue_pause") : noTauri());
export async function onQueueUpdate(cb: (s: QueueState) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<QueueState>("queue-update", (e) => cb(e.payload));
}

export interface RagStatus {
  folder: string; files: number; chunks: number; model: string; customUrl: string; indexing: boolean;
  /** «Файлы телефонов»: also index folders shared in Argus Node («Папки для Argus») */
  phones: boolean; phoneFiles: number;
  done: number; total: number; current: string; message: string; errors: string[];
}
export interface RagHit { source: string; text: string; score: number }
export const ragStatus = () => (isTauri ? tauriInvoke<RagStatus>("rag_status") : noTauri());
export const ragIndex = (folder: string, url: string | null, phones?: boolean) =>
  (isTauri ? tauriInvoke<RagStatus>("rag_index", { folder, url, phones: phones ?? null }) : noTauri());
export const ragSearch = (query: string, k = 5) => (isTauri ? tauriInvoke<RagHit[]>("rag_search", { query, k }) : noTauri());
export async function onRagProgress(cb: (s: RagStatus) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  return listen<RagStatus>("rag-progress", (e) => cb(e.payload));
}

export interface KiwixInfo { url: string; base: string | null; phone: boolean }
export interface KiwixBook {
  name: string; title: string; path: string; language: string; summary: string;
  /** .zim bytes (0 = unknown) */ size: number; articleCount: number; mediaCount: number;
  /** device id, "manual" or "usb" */ node: string; nodeLabel: string; base: string;
}
export interface WikiHit { title: string; path: string; snippet: string; book: string; bookTitle: string; nodeLabel: string; images?: LibImage[] }
export interface LibrarySource { node: string; label: string; base: string; transport: string; ok: boolean; error: string; books: number }
export interface LibraryOverview { url: string; sources: LibrarySource[]; books: KiwixBook[] }
export interface LibraryArticle { book: string; path: string; title: string; text: string; bookTitle: string; nodeLabel: string; images?: LibImage[] }
export interface LibraryContext { block: string; hits: WikiHit[] }

export const kiwixInfo = () => (isTauri ? tauriInvoke<KiwixInfo>("kiwix_info") : Promise.resolve({ url: "", base: MOCK_LIB.sources[0].base, phone: true }));
export const kiwixSetUrl = (url: string) => (isTauri ? tauriInvoke<void>("kiwix_set_url", { url }) : (MOCK_LIB.url = url, Promise.resolve()));
export const kiwixBooks = () => (isTauri ? tauriInvoke<KiwixBook[]>("kiwix_books") : Promise.resolve(MOCK_LIB.books));
export const kiwixSearch = (q: string) => librarySearch(q);
export const kiwixRead = (path: string) => libraryRead("", path).then((a) => a.text);

/** every source (nodes + manual URL) with its books */
export const libraryOverview = (fresh = false) =>
  isTauri ? tauriInvoke<LibraryOverview>("library_overview", { fresh }) : new Promise<LibraryOverview>((r) => setTimeout(() => r({ ...MOCK_LIB }), 300));
export const librarySearch = (query: string, lang?: string, limit?: number) =>
  isTauri ? tauriInvoke<WikiHit[]>("library_search", { query, lang: lang || null, limit: limit ?? null }) : mockLibSearch(query, lang, limit);
export const librarySuggest = (query: string, book?: string) =>
  isTauri ? tauriInvoke<WikiHit[]>("library_suggest", { query, book: book ?? null }) : mockLibSearch(query, undefined, 6).then((h) => h.map((x) => ({ ...x, snippet: "" })));
export const libraryRead = (book: string, path: string) =>
  isTauri ? tauriInvoke<LibraryArticle>("library_read", { book, path }) : Promise.resolve(mockArticle(book, path));
export const libraryContext = (query: string, lang?: string) =>
  isTauri ? tauriInvoke<LibraryContext | null>("library_context", { query, lang: lang || null })
    : mockLibSearch(query, undefined, 3).then((hits) => hits.length ? { hits, block: hits.map((h, i) => `[${i + 1}] «${h.title}» — ${h.bookTitle}\n${h.snippet}`).join("\n\n") + "\n---\n\n" } : null);
/** reader proxy base (http://127.0.0.1:port); null in the browser demo (the reader uses srcdoc) */
export const libraryProxy = () => (isTauri ? tauriInvoke<string>("library_proxy") : Promise.resolve(null as string | null));
/** [book, path] of the page the reader shows now (after following links inside it) */
export const libraryCurrent = () => (isTauri ? tauriInvoke<[string, string] | null>("library_current") : Promise.resolve(null));

/** "/content/<book>/<rest>" → [book, rest] */
export function splitContentPath(path: string): [string, string] | null {
  const m = /^\/?content\/([^/]+)\/?(.*)$/.exec(path.trim());
  return m ? [m[1], m[2]] : null;
}

// ---- mock library: three nodes, five books (sample data for screenshots; no book content is bundled)
const mb = (n: number) => n * 1024 * 1024;
const MOCK_LIB: LibraryOverview = {
  url: "",
  sources: [
    { node: "R58N9ABC", label: "Galaxy Note10+", base: "http://127.0.0.1:50163", transport: "usb", ok: true, error: "", books: 2 },
    { node: "R52T1234", label: "Galaxy S20", base: "http://192.168.42.129:50063", transport: "tether", ok: true, error: "", books: 2 },
    { node: "lan:192.168.1.77:50052", label: "Pixel 7 (Wi-Fi)", base: "http://192.168.1.77:50063", transport: "wifi", ok: true, error: "", books: 1 },
  ],
  books: [
    { name: "wikipedia_ru_medicine_maxi", title: "Википедия: медицина", path: "/content/wikipedia_ru_medicine_maxi", language: "rus", summary: "Статьи Википедии о медицине и здоровье", size: mb(1630), articleCount: 61200, mediaCount: 30100, node: "R58N9ABC", nodeLabel: "Galaxy Note10+", base: "" },
    { name: "wikihow_ru_maxi", title: "wikiHow (RU)", path: "/content/wikihow_ru_maxi", language: "rus", summary: "Пошаговые инструкции", size: mb(2950), articleCount: 23800, mediaCount: 120000, node: "R58N9ABC", nodeLabel: "Galaxy Note10+", base: "" },
    { name: "wikipedia_en_medicine_maxi", title: "Wikipedia: Medicine", path: "/content/wikipedia_en_medicine_maxi", language: "eng", summary: "Wikipedia articles about medicine", size: mb(2010), articleCount: 73400, mediaCount: 41000, node: "R52T1234", nodeLabel: "Galaxy S20", base: "" },
    { name: "gutenberg_ru_all", title: "Project Gutenberg (RU)", path: "/content/gutenberg_ru_all", language: "rus", summary: "Книги в общественном достоянии", size: mb(780), articleCount: 1900, mediaCount: 300, node: "R52T1234", nodeLabel: "Galaxy S20", base: "" },
    { name: "wikivoyage_ru_all_maxi", title: "Викигид", path: "/content/wikivoyage_ru_all_maxi", language: "rus", summary: "Путеводитель", size: mb(310), articleCount: 7600, mediaCount: 9100, node: "lan:192.168.1.77:50052", nodeLabel: "Pixel 7 (Wi-Fi)", base: "" },
  ],
};
// pictures: small diagrams generated locally (public/mock-lib, PIL), not real photos
const MOCK_ARTICLES: { book: string; slug: string; title: string; snippet: string; body: string[]; pics?: [string, string][] }[] = [
  { book: "wikipedia_ru_medicine_maxi", slug: "Обеззараживание_воды", title: "Обеззараживание воды", snippet: "Обеззараживание воды — уничтожение болезнетворных микроорганизмов: кипячение, хлорирование, фильтрация, ультрафиолет…",
    body: ["Обеззараживание воды — комплекс мер по уничтожению болезнетворных бактерий и вирусов в воде.", "Самый простой способ в походных условиях — кипячение. Химические методы (хлор, йод) требуют точной дозировки по инструкции к средству.", "(Пример страницы для демонстрации. В приложении здесь открывается настоящая статья из .zim с картинками и стилями.)"],
    pics: [["I/Boiling_pot.png", "Кипячение — самый надёжный способ обеззараживания"]] },
  { book: "wikihow_ru_maxi", slug: "Как_очистить_воду_в_походе", title: "Как очистить воду в походе", snippet: "Отстаивание, фильтр из ткани и угля, кипячение не менее минуты…",
    body: ["Шаг 1. Дайте воде отстояться и процедите её через чистую ткань.", "Шаг 2. Прокипятите.", "Шаг 3. Храните в чистой закрытой посуде."],
    pics: [["I/Filter_layers.png", "Самодельный фильтр: ткань, уголь, песок, гравий"], ["I/Settling.png", "Отстаивание: муть оседает на дно"], ["I/Water_jug.png", "Храните в чистой закрытой посуде"]] },
  { book: "wikipedia_ru_medicine_maxi", slug: "Переохлаждение", title: "Переохлаждение", snippet: "Гипотермия — состояние, при котором температура тела падает ниже нормы…",
    pics: [["I/Warm_blanket.png", "Укрыть и согревать постепенно"]],
    body: ["Переохлаждение (гипотермия) — понижение температуры тела ниже нормы.", "Первая помощь: укрыть от ветра и холода, снять мокрую одежду, согреть постепенно, дать тёплое питьё, если человек в сознании."] },
  { book: "wikipedia_en_medicine_maxi", slug: "Water_purification", title: "Water purification", snippet: "Water purification is the process of removing undesirable chemicals, biological contaminants…",
    body: ["Water purification is the process of removing undesirable chemicals, biological contaminants, suspended solids, and gases from water.", "(Sample page for the demo.)"] },
  { book: "wikivoyage_ru_all_maxi", slug: "Байкал", title: "Байкал", snippet: "Байкал — озеро тектонического происхождения в южной части Восточной Сибири…",
    body: ["Байкал — самое глубокое озеро на планете."] },
];
const mockPics = (a: (typeof MOCK_ARTICLES)[number]): LibImage[] => (a.pics ?? []).map(([p, caption]) => ({
  path: `/content/${a.book}/${p}`, lib: `argus-lib://${a.book}/${p}`, caption }));
const mockBookTitle = (b: string) => MOCK_LIB.books.find((x) => x.name === b)?.title ?? b;
const mockNodeOf = (b: string) => MOCK_LIB.books.find((x) => x.name === b)?.nodeLabel ?? "";
function mockLibSearch(q: string, lang?: string, limit = 20): Promise<WikiHit[]> {
  const w = q.trim().toLowerCase().split(/\s+/).filter((x) => x.length > 2).map((x) => x.slice(0, 5));
  const hits = MOCK_ARTICLES.filter((a) => {
    const l = MOCK_LIB.books.find((b) => b.name === a.book)?.language ?? "";
    if (lang && !(l.startsWith(lang) || (lang === "ru" && l === "rus") || (lang === "en" && l === "eng"))) return false;
    const t = (a.title + " " + a.snippet).toLowerCase();
    return !w.length || w.some((x) => t.includes(x));
  });
  const list = (hits.length ? hits : MOCK_ARTICLES.slice(0, 3)).slice(0, limit).map((a, i) => ({
    title: a.title, path: `/content/${a.book}/A/${a.slug}`, snippet: a.snippet, book: a.book, bookTitle: mockBookTitle(a.book), nodeLabel: mockNodeOf(a.book),
    images: i < 3 ? mockPics(a) : undefined,
  }));
  return new Promise((r) => setTimeout(() => r(list), 400));
}
function mockArticle(book: string, path: string): LibraryArticle {
  const sp = splitContentPath(path);
  const b = sp?.[0] ?? book;
  const slug = (sp?.[1] ?? path).split("/").pop() ?? "";
  const a = MOCK_ARTICLES.find((x) => x.slug === decodeURIComponent(slug)) ?? MOCK_ARTICLES[0];
  return { book: b, path: `/content/${b}/A/${a.slug}`, title: a.title, text: a.body.join("\n\n"), bookTitle: mockBookTitle(b), nodeLabel: mockNodeOf(b), images: mockPics(a) };
}
/** demo reader page (srcdoc) */
export function mockArticleHtml(path: string): string {
  const slug = decodeURIComponent((splitContentPath(path)?.[1] ?? path).split("/").pop() ?? "");
  const a = MOCK_ARTICLES.find((x) => x.slug === slug) ?? MOCK_ARTICLES[0];
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  return `<!doctype html><meta charset="utf-8"><style>body{font:15px/1.6 Georgia,serif;max-width:760px;margin:24px auto;padding:0 20px;color:#202122;background:#fff}h1{font-weight:normal;border-bottom:1px solid #a2a9b1}figure{margin:16px 0;padding:8px;border:1px solid #c8ccd1;background:#f8f9fa;font-size:13px}.box{height:140px;background:linear-gradient(135deg,#9fc4d8,#d7e7c4)}</style>
<h1>${esc(a.title)}</h1>${mockPics(a).slice(0, 1).map((im) => `<figure><img src="${new URL("mock-lib" + im.path, document.baseURI).href}" style="max-width:100%"><figcaption>${esc(im.caption)}</figcaption></figure>`).join("") || `<figure><div class="box"></div>Иллюстрация (демо)</figure>`}${a.body.map((p) => `<p>${esc(p)}</p>`).join("")}`;
}

// ---- «Командир» (commander.rs): local tables + «Сводка дня»
export interface CmdPerson { id: string; name: string; skills: string; health: string; note: string }
export interface CmdDuty { id: string; date: string; time: string; who: string; task: string }
export interface CmdSupply { id: string; name: string; qty: number; unit: string; perDay: number; note: string }
export interface CmdBarter { id: string; date: string; gave: string; got: string; with: string; note: string }
export interface CmdSettings { autoDaily: boolean; dailyAt: string; remote: boolean }
export interface CmdSummary { date: string; text: string; by: string; at: number }
export interface CommanderData { people: CmdPerson[]; duties: CmdDuty[]; supplies: CmdSupply[]; barter: CmdBarter[]; settings: CmdSettings; lastSummary: CmdSummary | null }
export type CmdTable = "people" | "duties" | "supplies" | "barter";

export const commanderGet = () => (isTauri ? tauriInvoke<CommanderData>("commander_get") : Promise.resolve(structuredClone(MOCK_CMD)));
export const commanderSaveRow = (table: CmdTable, row: object) =>
  isTauri ? tauriInvoke<CommanderData>("commander_save_row", { table, row }) : mockCmdSave(table, row);
export const commanderDeleteRow = (table: CmdTable, id: string) =>
  isTauri ? tauriInvoke<CommanderData>("commander_delete_row", { table, id })
    : (MOCK_CMD[table] = (MOCK_CMD[table] as { id: string }[]).filter((r) => r.id !== id) as never, Promise.resolve(structuredClone(MOCK_CMD)));
export const commanderSetSettings = (settings: CmdSettings) =>
  isTauri ? tauriInvoke<CommanderData>("commander_set_settings", { settings }) : (MOCK_CMD.settings = settings, Promise.resolve(structuredClone(MOCK_CMD)));
export const commanderFacts = (today: string, lang: string) =>
  isTauri ? tauriInvoke<string>("commander_facts", { today, lang }) : Promise.resolve(mockCmdFacts(today));
export const commanderSummary = (today: string, lang: string) =>
  isTauri ? tauriInvoke<CmdSummary>("commander_summary", { today, lang }) : new Promise<CmdSummary>((r) => setTimeout(() => {
    const s = { date: today, by: "qwen3-4b (демо)", at: Math.floor(Date.now() / 1000), text:
      "**Сводка дня**\n\n1. **Запасы:** меньше всего — питьевой воды (≈3 дня) и батареек АА (≈4 дня). Сегодня: набрать и прокипятить воду, проверить фонари, батарейки экономить.\n2. **Дежурства:** 08:00–12:00 Аня — вода и костёр; 20:00–00:00 Олег — ночной обход.\n3. **Здоровье:** у Миши кашель — тепло и питьё, следить за температурой.\n4. **Главное:** вода и тепло до вечера; обменять лишние консервы на батарейки." };
    MOCK_CMD.lastSummary = s; r(s);
  }, 1500));

/** «хватит на N дней» (null: daily use not set) */
export const daysLeft = (s: Pick<CmdSupply, "qty" | "perDay">) => (s.perDay > 0 ? Math.max(0, s.qty / s.perDay) : null);

const MOCK_CMD: CommanderData = {
  people: [
    { id: "p1", name: "Аня", skills: "медсестра, первая помощь", health: "здорова", note: "" },
    { id: "p2", name: "Олег", skills: "электрик, рация", health: "больное колено", note: "не носить тяжёлое" },
    { id: "p3", name: "Миша", skills: "готовит, рыбалка", health: "кашель", note: "12 лет" },
    { id: "p4", name: "Вера Петровна", skills: "шьёт, огород", health: "давление — таблетки свои", note: "" },
  ],
  duties: [
    { id: "d1", date: "", time: "08:00–12:00", who: "Аня", task: "вода и костёр" },
    { id: "d2", date: "", time: "20:00–00:00", who: "Олег", task: "ночной обход" },
    { id: "d3", date: "", time: "12:00–16:00", who: "Миша", task: "дрова" },
  ],
  supplies: [
    { id: "s1", name: "Питьевая вода", qty: 38, unit: "л", perDay: 12, note: "" },
    { id: "s2", name: "Гречка", qty: 6, unit: "кг", perDay: 0.6, note: "" },
    { id: "s3", name: "Консервы", qty: 22, unit: "шт", perDay: 3, note: "" },
    { id: "s4", name: "Батарейки АА", qty: 16, unit: "шт", perDay: 4, note: "фонари и рация" },
    { id: "s5", name: "Дрова", qty: 1.5, unit: "м³", perDay: 0.2, note: "" },
  ],
  barter: [
    { id: "b1", date: "2026-11-28", gave: "2 банки тушёнки", got: "8 батареек АА", with: "сосед с 3-го этажа", note: "" },
    { id: "b2", date: "2026-11-29", gave: "мешок картошки", got: "канистра 20 л", with: "Сергей (дача)", note: "" },
  ],
  settings: { autoDaily: false, dailyAt: "08:00", remote: false },
  lastSummary: null,
};
let mockCmdN = 10;
function mockCmdSave(table: CmdTable, row: object) {
  const list = MOCK_CMD[table] as { id: string }[];
  const r = { ...(row as { id?: string }) } as { id: string };
  if (!r.id) r.id = `m${mockCmdN++}`;
  const i = list.findIndex((x) => x.id === r.id);
  if (i >= 0) list[i] = r; else list.push(r);
  return Promise.resolve(structuredClone(MOCK_CMD));
}
function mockCmdFacts(today: string) {
  const s = [...MOCK_CMD.supplies].sort((a, b) => (daysLeft(a) ?? 1e9) - (daysLeft(b) ?? 1e9));
  return `Запасы:\n${s.map((x) => `- ${x.name}: ${x.qty} ${x.unit}, расход ${x.perDay}/день; ${daysLeft(x) != null ? `хватит на ${Math.floor(daysLeft(x)!)} дн.` : "расход не указан"}`).join("\n")}\n\nДежурства на ${today}:\n${MOCK_CMD.duties.filter((d) => !d.date || d.date === today).map((d) => `- ${d.time} · ${d.who} · ${d.task}`).join("\n")}\n\nЛюди:\n${MOCK_CMD.people.map((p) => `- ${p.name}; навыки: ${p.skills}; здоровье: ${p.health}`).join("\n")}`;
}

/** local calendar date YYYY-MM-DD (the Rust side has no time-zone library) */
export const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
