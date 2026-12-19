import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { DynamicBorder, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { Container, Markdown, matchesKey, Text } from "@earendil-works/pi-tui";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Usage = {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
};

/** A session file line: an assistant message, or a usage entry. Pi writes usage
 * entries for model work that is not a message of the session — delegated
 * agents, subagent child runs, cache warming — carrying provider/model/usage
 * flat instead of under `message`. */
type SessionLine = {
	type?: string;
	timestamp?: string;
	message?: { role?: string; provider?: string; model?: string; usage?: Usage; timestamp?: number };
	kind?: string;
	provider?: string;
	model?: string;
	usage?: Usage;
};

type ModelStats = {
	provider: string;
	model: string;
	/** Empty for the session's own turns; otherwise the usage source. */
	origin: string;
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	costTotal: number;
};

type CollectedStats = {
	days: number;
	fromTime?: number;
	toTime: number;
	sessionDir: string;
	filesScanned: number;
	filesMatched: number;
	models: Map<string, ModelStats>;
};

type ModelRef = { provider: string; id: string };

// Cost columns are Opus 5.5 equivalents: the same token counts priced at Opus
// 5.5 list rates (USD per 1M tokens). An estimate, not real spend — local and
// subscription providers do not bill per token.
const RATES = { input: 4, output: 20, cacheRead: 0.4, cacheWrite: 5 };
const opusCost = (tokens: number, rate: number): number => (tokens * rate) / 1_000_000;

/** Usage-entry kinds get a readable label; unknown kinds keep their own name. */
const KIND_LABELS: Record<string, string> = {
	"pi-agents:subagent": "agents",
	subagent: "subagent",
	cache_warm: "cache warm",
};
const kindLabel = (kind: string | undefined): string => (kind ? KIND_LABELS[kind] ?? kind : "usage");

const emptyStats = (provider: string, model: string, origin = ""): ModelStats => ({
	provider,
	model,
	origin,
	requests: 0,
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	costTotal: 0,
});

const NUMERIC_FIELDS = ["requests", "input", "output", "cacheRead", "cacheWrite", "totalTokens", "costTotal"] as const;

const sumInto = (target: ModelStats, row: ModelStats): void => {
	for (const field of NUMERIC_FIELDS) {
		target[field] += row[field];
	}
};

const sum = (rows: Iterable<ModelStats>): ModelStats => {
	const acc = emptyStats("", "");
	for (const row of rows) {
		sumInto(acc, row);
	}
	return acc;
};

const getSessionDir = (): string => {
	if (process.env.PI_CODING_AGENT_SESSION_DIR) {
		return process.env.PI_CODING_AGENT_SESSION_DIR;
	}
	const configDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	return join(configDir, "sessions");
};

const walkJsonlFiles = (dir: string): string[] => {
	const result: string[] = [];
	const stack = existsSync(dir) ? [dir] : [];
	while (stack.length > 0) {
		const current = stack.pop()!;
		let entries: string[] = [];
		try {
			entries = readdirSync(current);
		} catch {
			continue;
		}
		for (const entry of entries) {
			const fullPath = join(current, entry);
			let isDirectory = false;
			try {
				isDirectory = statSync(fullPath).isDirectory();
			} catch {
				continue;
			}
			if (isDirectory) {
				stack.push(fullPath);
			} else if (entry.endsWith(".jsonl")) {
				result.push(fullPath);
			}
		}
	}
	return result;
};

const parseDays = (args: string | undefined): number => {
	const text = (args ?? "").trim();
	if (!text) {
		return 0;
	}
	const match = text.match(/(?:^|\s)(?:--days|-d)\s+(-?\d+)(?:\s|$)/i) ?? text.match(/^(-?\d+)\s*d?$/i);
	const value = Number.parseInt(match?.[1] ?? "", 10);
	return Number.isFinite(value) && value >= 0 ? value : 0;
};

const parseFull = (args: string | undefined): boolean => /(?:^|\s)(?:--full|-f)(?:\s|$)/i.test(args ?? "");

const addUsage = (models: Map<string, ModelStats>, provider: string, model: string, usage: Usage, origin = "") => {
	const key = `${provider}/${model}#${origin}`;
	let row = models.get(key);
	if (!row) {
		row = emptyStats(provider, model, origin);
		models.set(key, row);
	}
	const input = usage.input ?? 0;
	const output = usage.output ?? 0;
	const cacheRead = usage.cacheRead ?? 0;
	const cacheWrite = usage.cacheWrite ?? 0;
	row.requests += 1;
	row.input += input;
	row.output += output;
	row.cacheRead += cacheRead;
	row.cacheWrite += cacheWrite;
	row.totalTokens += usage.totalTokens ?? input + output + cacheRead + cacheWrite;
	row.costTotal +=
		opusCost(input, RATES.input) +
		opusCost(output, RATES.output) +
		opusCost(cacheRead, RATES.cacheRead) +
		opusCost(cacheWrite, RATES.cacheWrite);
};

const collectStats = (days: number): CollectedStats => {
	const now = Date.now();
	const fromTime = days === 0 ? undefined : now - days * 24 * 60 * 60 * 1000;
	const sessionDir = getSessionDir();
	const files = walkJsonlFiles(sessionDir);
	const models = new Map<string, ModelStats>();
	let filesMatched = 0;

	for (const file of files) {
		let content = "";
		try {
			content = readFileSync(file, "utf8");
		} catch {
			continue;
		}

		let matchedInFile = false;
		for (const rawLine of content.split("\n")) {
			const line = rawLine.trim();
			if (!line) {
				continue;
			}
			let entry: SessionLine;
			try {
				entry = JSON.parse(line) as SessionLine;
			} catch {
				continue;
			}

			// Usage entries are what make delegated agents, subagent child runs,
			// and cache warming visible.
			if (entry.type === "usage" && entry.usage) {
				const entryTime = entry.timestamp ? Date.parse(entry.timestamp) : undefined;
				if (fromTime !== undefined && entryTime !== undefined && entryTime < fromTime) {
					continue;
				}
				addUsage(models, entry.provider ?? "unknown", entry.model ?? "unknown", entry.usage, kindLabel(entry.kind));
				matchedInFile = true;
				continue;
			}

			if (entry.type !== "message" || entry.message?.role !== "assistant" || !entry.message.usage) {
				continue;
			}
			const timestamp = entry.message.timestamp ?? (entry.timestamp ? Date.parse(entry.timestamp) : undefined);
			if (fromTime !== undefined && timestamp !== undefined && timestamp < fromTime) {
				continue;
			}
			addUsage(models, entry.message.provider ?? "unknown", entry.message.model ?? "unknown", entry.message.usage);
			matchedInFile = true;
		}
		if (matchedInFile) {
			filesMatched += 1;
		}
	}

	return { days, fromTime, toTime: now, sessionDir, filesScanned: files.length, filesMatched, models };
};

const numberFormat = new Intl.NumberFormat("en-US");
const formatNumber = (value: number): string => numberFormat.format(Math.round(value));

const formatCompactTokens = (value: number): string => {
	const rounded = Math.round(value);
	for (const [size, suffix] of [
		[1_000_000_000, "B"],
		[1_000_000, "M"],
		[1_000, "K"],
	] as const) {
		if (rounded >= size) {
			return `${(rounded / size).toFixed(1)}${suffix}`;
		}
	}
	return formatNumber(rounded);
};

const formatCost = (value: number): string => `$${value.toFixed(6)}`;

const formatDateTime = (value: number): string => {
	const date = new Date(value);
	const pad = (part: number): string => part.toString().padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
};

const tableRow = (cells: Array<string | number>): string => `| ${cells.join(" | ")} |`;

const modelCell = (row: ModelStats): string => {
	const id = "`" + row.provider + "/" + row.model + "`";
	return row.origin === "" ? id : `${id} *(${row.origin})*`;
};

/** The shared numeric cells: input through compact total to equivalent cost. */
const statCells = (row: ModelStats): string[] => [
	formatNumber(row.input),
	formatNumber(row.output),
	formatNumber(row.cacheRead),
	formatNumber(row.cacheWrite),
	formatNumber(row.totalTokens),
	formatCompactTokens(row.totalTokens),
	formatCost(row.costTotal),
];

const buildMarkdown = (
	stats: CollectedStats,
	currentKeys: { available: Set<string>; scoped: Set<string>; scopedModels: ModelRef[]; providerForId: Map<string, string> },
	full: boolean,
): string => {
	const range = stats.days === 0 ? "all time" : `last ${stats.days} days (${formatDateTime(stats.fromTime!)} ~ ${formatDateTime(stats.toTime)})`;

	// Provider prefixes drift as provider configs change, so the same model id can
	// be recorded under several providers. Combine those into one row per model id
	// and origin, labelled with the provider the model runs under now when the
	// registry can tell, otherwise the provider that carried the most tokens.
	const combined = new Map<string, ModelStats>();
	const dominant = new Map<string, ModelStats>();
	for (const row of stats.models.values()) {
		const key = `${row.model.toLowerCase()}#${row.origin}`;
		const acc = combined.get(key);
		if (!acc) {
			combined.set(key, { ...row });
			dominant.set(key, row);
		} else {
			sumInto(acc, row);
			if (row.totalTokens > dominant.get(key)!.totalTokens) {
				dominant.set(key, row);
			}
		}
	}
	for (const [key, acc] of combined) {
		acc.provider = currentKeys.providerForId.get(acc.model.toLowerCase()) ?? dominant.get(key)!.provider;
	}
	const all = [...combined.values()].sort((a, b) => b.totalTokens - a.totalTokens);

	// The scoped list is the current list when scoping is configured; anything
	// outside it folds into one row, even if still available. Without scoping the
	// current list is every available model. Matching is by provider/id or by bare
	// id, so a model that moved providers still counts as current. If neither list
	// can be read, every model keeps its own row.
	const currentList = currentKeys.scoped.size > 0 ? currentKeys.scoped : currentKeys.available;
	const isCurrent = (row: ModelStats): boolean =>
		full ||
		currentList.size === 0 ||
		currentList.has(`${row.provider}/${row.model}`.toLowerCase()) ||
		currentList.has(row.model.toLowerCase());
	const current = all.filter(isCurrent);
	const retired = all.filter((row) => !isCurrent(row));

	// Scoped models stay listed even with no usage in the range.
	const zeroRows: ModelStats[] = currentKeys.scopedModels
		.filter((model) => !all.some((row) => row.model.toLowerCase() === model.id.toLowerCase()))
		.map((model) => emptyStats(model.provider, model.id))
		.sort((a, b) => `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`));

	const totals = sum(all);
	const delegated = sum(all.filter((row) => row.origin !== ""));
	const retiredTotals = sum(retired);

	const lines: string[] = [
		"# Pi Token Usage Stats",
		"",
		`- Range: ${range}`,
		`- Session dir: \`${stats.sessionDir}\``,
		`- Files scanned: ${formatNumber(stats.filesScanned)}, matched sessions: ${formatNumber(stats.filesMatched)}`,
		`- Model requests: ${formatNumber(totals.requests)} (session ${formatNumber(totals.requests - delegated.requests)}, delegated ${formatNumber(delegated.requests)})`,
		`- Total tokens: ${formatNumber(totals.totalTokens)}`,
		`- Opus 5.5 equiv. cost: ${formatCost(totals.costTotal)}`,
		delegated.requests > 0
			? `- Delegated (agents and subagents): ${formatNumber(delegated.requests)} requests, ${formatNumber(delegated.totalTokens)} tokens, ${formatCost(delegated.costTotal)} equivalent`
			: "- Delegated (agents and subagents): none in this range",
		`- Cost basis: Opus 5.5 list rates ($${RATES.input}/M in, $${RATES.output}/M out, $${RATES.cacheRead}/M cache read, $${RATES.cacheWrite}/M cache write) — estimate, not real spend`,
		full
			? "- Model rows: every model on its own row (`--full`)"
			: `- Model rows: ${current.length + zeroRows.length} shown, ${retired.length} merged into "older models"` +
			  (currentKeys.scopedModels.length > 0 ? ` (all ${currentKeys.scopedModels.length} scoped models listed)` : ""),
		"",
		"## Overview",
		"",
		tableRow(["Input", "Output", "Cache Read", "Cache Write", "Total", "Total (compact)", "Opus 5.5 equivalent"]),
		tableRow(["---:", "---:", "---:", "---:", "---:", "---:", "---:"]),
		tableRow(statCells(totals)),
		"",
		"## By model",
		"",
	];

	if (all.length === 0) {
		lines.push("No token usage records found in the selected range.");
		return lines.join("\n");
	}

	lines.push(tableRow(["Model", "Requests", "Input", "Output", "Cache Read", "Cache Write", "Total", "Total (compact)", "Opus 5.5 equivalent"]));
	lines.push(tableRow(["---", "---:", "---:", "---:", "---:", "---:", "---:", "---:", "---:"]));
	for (const row of [...current, ...zeroRows]) {
		lines.push(tableRow([modelCell(row), formatNumber(row.requests), ...statCells(row)]));
	}

	if (retired.length > 0) {
		lines.push(tableRow([`*older models (${retired.length})*`, formatNumber(retiredTotals.requests), ...statCells(retiredTotals)]));
		lines.push("");
		lines.push("_Models outside the current model list are summed into the row above. Run `/tokens --full` to list each one separately._");
	}

	return lines.join("\n");
};

const showMarkdown = async (markdown: string, ctx: ExtensionCommandContext) => {
	if (ctx.mode !== "tui") {
		console.log(markdown);
		return;
	}
	await ctx.ui.custom((_tui, theme, _kb, done) => {
		const container = new Container();
		const border = new DynamicBorder((s: string) => theme.fg("accent", s));
		const mdTheme = getMarkdownTheme();
		container.addChild(border);
		container.addChild(new Text(theme.fg("accent", theme.bold("Pi Token Stats")), 1, 0));
		container.addChild(new Markdown(markdown, 1, 1, mdTheme));
		container.addChild(new Text(theme.fg("dim", "Press Enter or Esc to close"), 1, 0));
		container.addChild(border);
		return {
			render: (width: number) => container.render(width),
			invalidate: () => container.invalidate(),
			handleInput: (data: string) => {
				if (matchesKey(data, "enter") || matchesKey(data, "escape")) {
					done(undefined);
				}
			},
		};
	});
};

/** Lowercase match keys: `provider/id` and the bare id, so a model that moved
 * between providers still counts as the same model. */
const modelMatchKeys = (model: ModelRef): string[] => [`${model.provider}/${model.id}`.toLowerCase(), model.id.toLowerCase()];

/**
 * Which models the By model table treats as current. `available` is the full
 * catalogue; `scoped` is the subset enabled in `/scoped-models` or `--models`.
 * When scoping is configured the scoped list is the current list.
 * `providerForId` maps a bare model id to the provider it runs under now.
 */
const currentModelKeys = (
	ctx: ExtensionCommandContext,
): { available: Set<string>; scoped: Set<string>; scopedModels: ModelRef[]; providerForId: Map<string, string> } => {
	const available = new Set<string>();
	const providerForId = new Map<string, string>();
	for (const model of ctx.modelRegistry.getAvailable() ?? []) {
		for (const key of modelMatchKeys(model)) {
			available.add(key);
		}
		providerForId.set(model.id.toLowerCase(), model.provider);
	}
	const scopedModels = (ctx.scopedModels ?? []).map((entry) => entry.model);
	const scoped = new Set<string>();
	for (const model of scopedModels) {
		for (const key of modelMatchKeys(model)) {
			scoped.add(key);
		}
		providerForId.set(model.id.toLowerCase(), model.provider);
	}
	return { available, scoped, scopedModels, providerForId };
};

const completions: AutocompleteItem[] = [
	{ value: "0", label: "0", description: "All history (default)" },
	{ value: "7", label: "7", description: "Last 7 days" },
	{ value: "30", label: "30", description: "Last 30 days" },
	{ value: "--full", label: "--full", description: "Keep every model on its own row" },
];

export default function (pi: ExtensionAPI) {
	const command = {
		description: "Show pi session token usage as Opus 5.5 equivalent cost. Argument is a day count: default is all history, pass N for the last N days. Models outside the current model list merge into one 'older models' row; scoped models stay listed even without usage; add --full to split them",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const filtered = completions.filter((item) => item.value.startsWith(prefix.trim()));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args: string | undefined, ctx: ExtensionCommandContext) => {
			const days = parseDays(args);
			const full = parseFull(args);
			if (ctx.hasUI) {
				ctx.ui.notify(`Counting token usage (${days === 0 ? "all time" : `last ${days} days`})...`, "info");
			}
			const stats = collectStats(days);
			await showMarkdown(buildMarkdown(stats, currentModelKeys(ctx), full), ctx);
		},
	};

	pi.registerCommand("tokens", command);
	pi.registerCommand("token-stats", command);
}
