/**
 * token-stats - 详细的 LLM 性能指标
 *
 * 自动加载。默认以多行模式替换底栏（不与内置 footer 冲突，调用 ctx.ui.setFooter 完全替换）。
 *
 * 显示字段（按行）：
 *   第 1 行: 状态指示器 · 模型 · turn 序号 · TTFT · 已耗时 · 运行中的工具数 · stop reason
 *   第 2 行: 实时 tok/s（1s 滑动窗口）· 平均 tok/s · 输出 token（估算 / 真实 · text · thinking）
 *   第 3 行: Context 使用率 · 输入 token · 缓存命中 · 本轮 cost
 *
 * 命令:
 *   /tokenstats                - 在 off / brief / full 之间循环
 *   /tokenstats off|brief|full - 直接设置
 *
 * 备注：
 *   - 字符数按 CHARS_PER_TOKEN 估算 token，仅用于实时显示；message_end 后用真实 usage.output 校正。
 *   - TTFT = 首个 text_delta/thinking_delta 距 turn_start 的时间。
 *   - 多消息 turn（工具调用往返）中数据跨消息累积；session_* 字段是整个 session 的累计。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";

type Mode = "off" | "brief" | "full";
type Sample = { t: number; c: number };

const WINDOW_MS = 1000;
const CHARS_PER_TOKEN = 4;

interface RealUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning: number;
	cost: number;
	stopReason: string;
}

interface ThemeAPI {
	fg: (color: string, text: string) => string;
	bg?: (color: string, text: string) => string;
	bold: (text: string) => string;
	italic?: (text: string) => string;
	underline?: (text: string) => string;
}

export default function (pi: ExtensionAPI) {
	// --- 配置 ---
	let mode: Mode = "full";
	let currentTui: { requestRender: () => void } | null = null;

	// --- 每 turn 状态 ---
	let turnNumber = 0;
	let turnT0 = 0;
	let firstDeltaAt = 0;
	let samples: Sample[] = [];
	let totalChars = 0;
	let textChars = 0;
	let thinkingChars = 0;
	let lastUsage: RealUsage | null = null;
	let lastStopReason = "";

	// --- 工具执行状态 ---
	let toolsRunning = 0;
	let toolsDone = 0;
	let toolsErrored = 0;

	// --- session 累计 ---
	let sessIn = 0;
	let sessOut = 0;
	let sessCached = 0;
	let sessCost = 0;
	let sessTurns = 0;

	// --- 渲染辅助 ---

	const fmt = (n: number): string =>
		n < 1000 ? `${Math.round(n)}` : `${(n / 1000).toFixed(n < 10000 ? 2 : 1)}k`;

	const pctStr = (a: number, b: number): string => (b > 0 ? ` (${((a / b) * 100).toFixed(0)}%)` : "");

	function speeds(): { inst: number; avg: number; estTok: number } {
		const now = Date.now();
		const winChars = samples.reduce((s, x) => s + x.c, 0);
		const elapsed = Math.max(0.001, (now - turnT0) / 1000);
		return {
			inst: winChars / CHARS_PER_TOKEN / (WINDOW_MS / 1000),
			avg: totalChars / CHARS_PER_TOKEN / elapsed,
			estTok: totalChars / CHARS_PER_TOKEN,
		};
	}

	function renderFull(
		ctx: { model?: { id: string }; getContextUsage: () => { tokens: number; contextWindow?: number } | null },
		theme: ThemeAPI,
		width: number,
	): string[] {
		const { inst, avg, estTok } = speeds();
		const streaming = samples.length > 0 || totalChars > 0;
		const completed = lastUsage !== null && !streaming;
		const elapsed = firstDeltaAt > 0 ? (Date.now() - turnT0) / 1000 : (Date.now() - turnT0) / 1000;
		const ttft = firstDeltaAt > 0 ? firstDeltaAt - turnT0 : 0;

		const indicator = streaming
			? theme.fg("accent", "●")
			: completed
				? theme.fg("success", "✓")
				: theme.fg("muted", "○");

		// 模型名截断
		const modelId = ctx.model?.id ?? "no-model";
		const modelShort = modelId.length > 36 ? modelId.slice(0, 33) + "…" : modelId;

		// 第 1 行：状态 / 模型 / turn / TTFT / 已耗时 / 工具数 / stop reason
		const l1: string[] = [
			indicator,
			theme.bold(modelShort),
			theme.fg("dim", `turn ${turnNumber}`),
		];
		if (ttft > 0) l1.push(theme.fg(ttft < 500 ? "success" : ttft < 1500 ? "accent" : "warning", `TTFT ${ttft.toFixed(0)}ms`));
		if (elapsed > 0) l1.push(theme.fg("dim", `${elapsed.toFixed(1)}s`));
		if (toolsRunning > 0) l1.push(theme.fg("warning", `⚙ ${toolsRunning} tool${toolsRunning > 1 ? "s" : ""}`));
		else if (toolsDone > 0) l1.push(theme.fg("dim", `⚙ ${toolsDone}${toolsErrored > 0 ? theme.fg("error", `/${toolsErrored}!`) : ""}`));
		if (lastStopReason && lastStopReason !== "stop" && lastStopReason !== "toolUse") {
			l1.push(theme.fg("error", lastStopReason));
		}
		const line1 = truncateToWidth(l1.join(theme.fg("dim", " · ")), width);

		// 第 2 行：速度 / token 数
		const l2: string[] = [
			theme.fg("accent", `⚡ ${inst.toFixed(1)} tok/s`),
			theme.fg("dim", `avg ${avg.toFixed(1)}`),
		];
		if (lastUsage) {
			l2.push(theme.fg("success", `out ${fmt(lastUsage.output)}`));
			if (lastUsage.reasoning > 0) l2.push(theme.fg("muted", `think ${fmt(lastUsage.reasoning)}`));
		} else if (streaming) {
			l2.push(theme.fg("muted", `out ≈ ${estTok.toFixed(0)}`));
			const t = (thinkingChars / CHARS_PER_TOKEN).toFixed(0);
			const x = (textChars / CHARS_PER_TOKEN).toFixed(0);
			l2.push(theme.fg("dim", `(text ${x}${thinkingChars > 0 ? ` · think ${t}` : ""})`));
		}
		const line2 = truncateToWidth(l2.join(theme.fg("dim", " · ")), width);

		// 第 3 行：context / input / cache / cost
		const l3: string[] = [];
		const ctxU = safeGetContextUsage(ctx);
		if (ctxU && ctxU.tokens !== undefined) {
			const win = ctxU.contextWindow ?? 0;
			l3.push(theme.fg("muted", `ctx ${fmt(ctxU.tokens)}${win ? `/${fmt(win)}${pctStr(ctxU.tokens, win)}` : ""}`));
		}
		if (lastUsage) {
			l3.push(theme.fg("muted", `in ${fmt(lastUsage.input)}`));
			if (lastUsage.cacheRead > 0) l3.push(theme.fg("muted", `cached ${fmt(lastUsage.cacheRead)}`));
			l3.push(theme.fg("accent", `$${lastUsage.cost.toFixed(4)}`));
		} else if (sessCost > 0) {
			l3.push(theme.fg("muted", `sess $${sessCost.toFixed(4)}`));
		}
		const line3 = l3.length > 0 ? truncateToWidth(l3.join(theme.fg("dim", " · ")), width) : "";

		// 第 4 行（可选）：session 累计
		const sess: string[] = [];
		if (sessTurns > 1) {
			sess.push(theme.fg("dim", `sess ${sessTurns} turn${sessTurns > 1 ? "s" : ""}`));
			sess.push(theme.fg("dim", `↓${fmt(sessOut)} ↑${fmt(sessIn)}`));
			if (sessCached > 0) sess.push(theme.fg("dim", `cached ${fmt(sessCached)}`));
			sess.push(theme.fg("dim", `$${sessCost.toFixed(4)}`));
		}
		const line4 = sess.length > 0 ? truncateToWidth(sess.join(theme.fg("dim", " · ")), width) : "";

		return [line1, line2, line3, line4].filter(Boolean);
	}

	function renderBrief(
		ctx: { model?: { id: string } },
		theme: ThemeAPI,
		width: number,
	): string {
		const { inst, avg } = speeds();
		const streaming = samples.length > 0 || totalChars > 0;
		const completed = lastUsage !== null && !streaming;
		const elapsed = firstDeltaAt > 0 ? (Date.now() - turnT0) / 1000 : 0;
		const ttft = firstDeltaAt > 0 ? firstDeltaAt - turnT0 : 0;
		const modelId = ctx.model?.id ?? "—";
		const modelShort = modelId.length > 20 ? modelId.slice(0, 17) + "…" : modelId;
		const parts: string[] = [
			streaming ? theme.fg("accent", "●") : completed ? theme.fg("success", "✓") : theme.fg("muted", "○"),
			theme.bold(modelShort),
			theme.fg("accent", `⚡ ${inst.toFixed(1)} tok/s`),
			theme.fg("dim", `avg ${avg.toFixed(1)}`),
		];
		if (ttft > 0) parts.push(theme.fg("dim", `TTFT ${ttft}ms`));
		if (elapsed > 0) parts.push(theme.fg("dim", `${elapsed.toFixed(1)}s`));
		if (lastUsage) parts.push(theme.fg("muted", `$${lastUsage.cost.toFixed(4)}`));
		if (toolsRunning > 0) parts.push(theme.fg("warning", `⚙${toolsRunning}`));
		return truncateToWidth(parts.join(theme.fg("dim", " · ")), width);
	}

	function safeGetContextUsage(ctx: unknown): { tokens: number; contextWindow?: number } | null {
		try {
			const fn = (ctx as { getContextUsage?: () => unknown }).getContextUsage;
			if (typeof fn !== "function") return null;
			const r = fn.call(ctx);
			if (r && typeof r === "object" && "tokens" in r) {
				return r as { tokens: number; contextWindow?: number };
			}
			return null;
		} catch {
			return null;
		}
	}

	function rerender() {
		if (currentTui) {
			try {
				currentTui.requestRender();
			} catch {
				/* ignore */
			}
		}
	}

	function applyMode(ctx: {
		ui: {
			setFooter: (fn: undefined | ((tui: unknown, theme: unknown) => { render: (w: number) => string[]; invalidate: () => void })) => void;
			setStatus: (key: string, text: string | undefined) => void;
			theme: ThemeAPI;
		};
	}) {
		if (mode === "off") {
			ctx.ui.setFooter(undefined);
			ctx.ui.setStatus("token-stats", undefined);
			return;
		}
		if (mode === "full") {
			ctx.ui.setStatus("token-stats", undefined);
			ctx.ui.setFooter(((tui: unknown, theme: unknown) => {
				currentTui = tui as { requestRender: () => void };
				const t = theme as ThemeAPI;
				const c = ctx as unknown as {
					model?: { id: string };
					getContextUsage: () => { tokens: number; contextWindow?: number } | null;
				};
				return {
					invalidate() {
						/* state-based, nothing to invalidate */
					},
					render(width: number): string[] {
						return renderFull(c, t, width);
					},
				};
			}) as Parameters<typeof ctx.ui.setFooter>[0]);
			rerender();
		} else {
			// brief
			ctx.ui.setFooter(undefined);
			const t = ctx.ui.theme;
			const c = ctx as unknown as { model?: { id: string } };
			ctx.ui.setStatus("token-stats", renderBrief(c, t, 120));
		}
	}

	// --- 事件钩子 ---

	pi.on("session_start", async (_event, ctx) => {
		applyMode(ctx);
	});

	pi.on("turn_start", async (_event, ctx) => {
		turnNumber++;
		sessTurns++;
		turnT0 = Date.now();
		firstDeltaAt = 0;
		samples = [];
		totalChars = 0;
		textChars = 0;
		thinkingChars = 0;
		lastUsage = null;
		lastStopReason = "";
		toolsRunning = 0;
		toolsDone = 0;
		toolsErrored = 0;
		applyMode(ctx);
	});

	pi.on("message_update", async (event, ctx) => {
		const e = (event as { assistantMessageEvent?: { type: string; delta?: string } }).assistantMessageEvent;
		if (!e) return;
		const now = Date.now();
		let added = 0;
		if (e.type === "text_delta") {
			added = e.delta?.length ?? 0;
			textChars += added;
		} else if (e.type === "thinking_delta") {
			added = e.delta?.length ?? 0;
			thinkingChars += added;
		}
		if (added === 0) return;

		if (firstDeltaAt === 0) firstDeltaAt = now;
		totalChars += added;
		samples.push({ t: now, c: added });
		while (samples.length && samples[0].t < now - WINDOW_MS) samples.shift();

		if (mode === "brief") applyMode(ctx);
		else rerender();
	});

	pi.on("message_end", async (event, ctx) => {
		const msg = (event as { message?: { role?: string; usage?: any; stopReason?: string } }).message;
		if (!msg || msg.role !== "assistant" || !msg.usage) return;
		const u = msg.usage;
		lastUsage = {
			input: u.input ?? 0,
			output: u.output ?? 0,
			cacheRead: u.cacheRead ?? 0,
			cacheWrite: u.cacheWrite ?? 0,
			reasoning: u.reasoning ?? 0,
			cost: u.cost?.total ?? 0,
			stopReason: msg.stopReason ?? "stop",
		};
		lastStopReason = lastUsage.stopReason;
		sessIn += lastUsage.input;
		sessOut += lastUsage.output;
		sessCached += lastUsage.cacheRead;
		sessCost += lastUsage.cost;

		if (mode === "brief") applyMode(ctx);
		else rerender();
	});

	pi.on("tool_execution_start", async (_event, ctx) => {
		toolsRunning++;
		if (mode === "brief") applyMode(ctx);
		else rerender();
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		const ev = event as { isError?: boolean };
		toolsRunning = Math.max(0, toolsRunning - 1);
		if (ev.isError) toolsErrored++;
		else toolsDone++;
		if (mode === "brief") applyMode(ctx);
		else rerender();
	});

	pi.on("turn_end", async (_event, ctx) => {
		if (mode === "brief") applyMode(ctx);
		rerender();
	});

	pi.on("session_shutdown", async () => {
		currentTui = null;
	});

	// --- 命令 ---

	pi.registerCommand("tokenstats", {
		description: "Toggle detailed token/performance stats: [off|brief|full] (cycles if no arg)",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			const next = ((): Mode => {
				if (arg === "" || arg === "toggle" || arg === "t") {
					return mode === "off" ? "full" : mode === "full" ? "brief" : "off";
				}
				if (arg === "off" || arg === "0") return "off";
				if (arg === "brief" || arg === "b" || arg === "1") return "brief";
				if (arg === "full" || arg === "f" || arg === "2") return "full";
				return mode;
			})();
			if (arg && !["off", "0", "brief", "b", "1", "full", "f", "2", "", "toggle", "t"].includes(arg)) {
				ctx.ui.notify("Usage: /tokenstats [off|brief|full]", "error");
				return;
			}
			mode = next;
			applyMode(ctx);
			const t = ctx.ui.theme;
			const label =
				mode === "full"
					? `${t.fg("success", "token-stats:")} ${t.bold(mode)} ${t.fg("dim", "(multi-line footer)")}`
					: mode === "brief"
						? `${t.fg("accent", "token-stats:")} ${t.bold(mode)} ${t.fg("dim", "(one-line status)")}`
						: `${t.fg("dim", "token-stats:")} ${t.bold(mode)}`;
			ctx.ui.notify(label, "info");
		},
	});
}