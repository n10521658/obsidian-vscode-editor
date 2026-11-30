import { App, Menu, Modal, Notice, Setting, TFile, TFolder } from "obsidian";
import CodeFilesPlugin from "./main";
import { stableId } from "./flowchartCanvas";
import {
	ReadsTag,
	capLabel,
	coversSheet,
	parseReadsTag,
	quoteSheet,
	readLabelLine,
	workbookIdentityOf,
} from "./workbookTags";
import {
	CellFacts,
	CellFormat,
	WorkbookInfo,
	loadCellFormats,
	loadSharedStrings,
	loadWorkbookInfo,
	readSheetValues,
	valueKeyDisplay,
} from "./workbookModel";
import {
	EdgeInfoSection,
	codeSpan,
	edgeInfoHeading,
	edgeInfoLabel,
	edgeInfoPathFor,
	parseEmbedSize,
	sectionKey,
	writeEdgeInfo,
} from "./edgeInfo";

/**
 * Canvas selection menu (right-click a multi-node selection) ▸
 * "Generate subflowchart links" ▸ — both actions only look at the selected
 * nodes: links are drawn between selected nodes only, and only generated
 * edges between two selected nodes are updated or removed.
 *
 * **Generate subflowchart links** — connects the selected workbook/sheet
 * sub-flowchart canvases from their tags alone (see
 * workbookTags.ts; no workbook is re-read). For every embedded canvas B and
 * every `reads` tag on it (B's sheet reads source sheet S): the other embedded
 * canvases covering S are found — a sheet canvas of S beats a workbook canvas
 * holding S; a canvas that contains B (B's own workbook) is skipped, as are
 * reads B covers itself — and one edge A → B is drawn per pair ("B reads from
 * A"), labelled with B's cells and formulas
 * (`Forecast!D18:D40: =[KFC 261012.xlsx]Production!E32`; the reader's sheet is
 * named when B is a workbook canvas).
 *
 * **Generate experimental subflowchart links** — for legacy sheets where
 * values were copy/pasted by hand: reads the cached cell values of every
 * embedded canvas's sheet(s) and draws one undirected dotted edge per pair of
 * canvases that share at least one exact value (number 1 ≠ text "1"),
 * listing every shared value and the cells holding it on each side
 * (`42.5: B7, C9 ↔ Data!F12`) — rarest values first. That listing goes into
 * `<canvas>-edge-info.md` next to the canvas (one section per edge, see
 * edgeInfo.ts) and the edge label embeds its section with an inline sync embed
 * (`![[…-edge-info.md#section|n shared value(s){sync-embed:true,…}]]`,
 * sync-embeds plugin; size = the `edgeLabelEmbedSize` setting). Asks first for the
 * cells to filter out by value, type or number format (prefilled from and
 * saved back to the "Experimental link ignored values" setting; syntax in
 * parseCellFilter).
 *
 * Generated edges have deterministic ids (`xlink:` / `xvalue:` seeds), so a
 * re-run updates their labels in place (user colour/sides kept) and removes
 * generated edges whose link no longer holds; the two kinds never touch each
 * other's edges, and hand-drawn edges are never touched. Applied through
 * `canvas.setData`, which pushes an undo step.
 */

export const GENERATE_LINKS_TITLE = "Generate subflowchart links";
export const GENERATE_VALUE_LINKS_TITLE = "Generate experimental subflowchart links";

/** Lines per value-link label (each line = one shared value). */
const MAX_VALUE_LINES = 200;
/** Cells listed per side and value. */
const MAX_VALUE_CELLS = 10;

interface EmbeddedCanvas {
	nodeId: string;
	file: string;
	identity: { kind: "sheet" | "workbook"; path: string };
	reads: ReadsTag[];
	x: number;
	y: number;
	width: number;
	height: number;
}

async function readTags(app: App, path: string): Promise<string[]> {
	const f = app.vault.getAbstractFileByPath(path);
	if (!(f instanceof TFile)) return [];
	try {
		const tags = JSON.parse(await app.vault.cachedRead(f))?.metadata?.frontmatter?.tags;
		return Array.isArray(tags) ? tags.filter((t: unknown): t is string => typeof t === "string") : [];
	} catch {
		return [];
	}
}

/** Embedded generated workbook/sheet canvases plus the ids of every embedded canvas file node. */
async function collectEmbedded(
	app: App,
	data: any,
	only: Set<string>,
): Promise<{ embedded: EmbeddedCanvas[]; fileNodeIds: string[] }> {
	const tagCache = new Map<string, Promise<string[]>>();
	const embedded: EmbeddedCanvas[] = [];
	const fileNodeIds: string[] = [];
	for (const n of data.nodes as any[]) {
		if (!only.has(n.id)) continue;
		if (n.type !== "file" || typeof n.file !== "string" || !n.file.endsWith(".canvas")) continue;
		fileNodeIds.push(n.id);
		let p = tagCache.get(n.file);
		if (!p) tagCache.set(n.file, (p = readTags(app, n.file)));
		const tags = await p;
		const identity = workbookIdentityOf(tags);
		if (!identity) continue;
		const reads = tags.map(parseReadsTag).filter((r): r is ReadsTag => r !== null);
		embedded.push({ nodeId: n.id, file: n.file, identity, reads, x: n.x, y: n.y, width: n.width, height: n.height });
	}
	return { embedded, fileNodeIds };
}

/** Facing sides for an edge from box a to box b. */
function sidesFor(a: EmbeddedCanvas, b: EmbeddedCanvas): { fromSide: string; toSide: string } {
	const dx = b.x + b.width / 2 - (a.x + a.width / 2);
	const dy = b.y + b.height / 2 - (a.y + a.height / 2);
	if (Math.abs(dy) >= Math.abs(dx)) return dy >= 0 ? { fromSide: "bottom", toSide: "top" } : { fromSide: "top", toSide: "bottom" };
	return dx >= 0 ? { fromSide: "right", toSide: "left" } : { fromSide: "left", toSide: "right" };
}

/** A workbook canvas holding the other node's sheet — container, not a peer. */
function contains(a: EmbeddedCanvas, b: EmbeddedCanvas): boolean {
	return a.identity.kind === "workbook" && b.identity.path.startsWith(a.identity.path + "/");
}

export interface SubflowchartLinksResult {
	embedded: number;
	links: number;
	added: number;
	updated: number;
	removed: number;
}

/**
 * Replaces the generated edges of one kind (`seedPrefix`) with `wanted`
 * (id → edge without id), keeping user styling on edges that survive.
 */
function generatedEdgeIds(seedPrefix: string, fileNodeIds: string[]): Set<string> {
	const ids = new Set<string>();
	for (const x of fileNodeIds) for (const y of fileNodeIds) if (x !== y) ids.add(edgeId(seedPrefix, x, y));
	return ids;
}

function applyEdges(canvas: any, data: any, fileNodeIds: string[], seedPrefix: string, wanted: Map<string, any>, embedded: number): SubflowchartLinksResult {
	const generatedIds = generatedEdgeIds(seedPrefix, fileNodeIds);
	const result: SubflowchartLinksResult = { embedded, links: wanted.size, added: 0, updated: 0, removed: 0 };
	const edges: any[] = [];
	for (const e of data.edges as any[]) {
		const want = wanted.get(e.id);
		if (want) {
			if (e.label !== want.label) result.updated++;
			edges.push({ ...e, label: want.label });
			wanted.delete(e.id);
		} else if (generatedIds.has(e.id)) {
			result.removed++;
		} else {
			edges.push(e);
		}
	}
	for (const [id, e] of wanted) {
		edges.push({ id, ...e });
		result.added++;
	}
	if (result.added + result.updated + result.removed > 0) {
		canvas.setData({ ...data, edges });
		canvas.requestSave();
	}
	return result;
}

function edgeId(prefix: string, from: string, to: string): string {
	return stableId(`${prefix}:${from}->${to}`);
}

// ---------- formula links (tags) ----------

export async function generateSubflowchartLinks(app: App, canvas: any, selectedIds: Set<string>): Promise<SubflowchartLinksResult> {
	const data = canvas.getData();
	const { embedded, fileNodeIds } = await collectEmbedded(app, data, selectedIds);

	const pairs = new Map<string, { a: EmbeddedCanvas; b: EmbeddedCanvas; lines: string[] }>();
	for (const b of embedded) {
		for (const r of b.reads) {
			if (coversSheet(b.identity, r.source)) continue; // internal to B
			const coverers = embedded.filter((a) => a !== b && coversSheet(a.identity, r.source) && !contains(a, b));
			const sheetLevel = coverers.filter((a) => a.identity.kind === "sheet");
			for (const a of sheetLevel.length > 0 ? sheetLevel : coverers) {
				const key = `${a.nodeId}->${b.nodeId}`;
				let p = pairs.get(key);
				if (!p) pairs.set(key, (p = { a, b, lines: [] }));
				p.lines.push(readLabelLine(r, b.identity.kind === "workbook"));
			}
		}
	}

	const wanted = new Map<string, any>();
	for (const { a, b, lines } of pairs.values()) {
		wanted.set(edgeId("xlink", a.nodeId, b.nodeId), {
			fromNode: a.nodeId,
			toNode: b.nodeId,
			toEnd: "arrow",
			label: capLabel(lines),
			...sidesFor(a, b),
		});
	}
	return applyEdges(canvas, data, fileNodeIds, "xlink", wanted, embedded.length);
}

// ---------- experimental value links (cached values) ----------

const CELL_TYPES = ["number", "string", "bool", "date", "formula", "constant"] as const;
type CellTypeWord = (typeof CELL_TYPES)[number];

/** A compiled filter box: true = leave the cell out of the experimental links. */
export type CellFilter = (cell: CellFacts) => boolean;

/** `pattern` → whole-string match; `/pattern/flags` → as written (search). */
function compilePattern(src: string): RegExp {
	const lit = /^\/(.*)\/([a-z]*)$/s.exec(src);
	// g/y make RegExp.test stateful (lastIndex) — drop them.
	return lit ? new RegExp(lit[1], lit[2].replace(/[gy]/g, "")) : new RegExp(`^(?:${src})$`);
}

function compileTerm(term: string): CellFilter {
	const m = /^(!?)(type|format|value):(.*)$/is.exec(term);
	if (!m) {
		const re = compilePattern(term);
		return (c) => re.test(c.value);
	}
	const negate = m[1] === "!";
	const field = m[2].toLowerCase();
	const arg = m[3].trim();
	if (!arg) throw new Error(`"${field}:" needs a value`);
	let test: CellFilter;
	if (field === "type") {
		const words = arg.toLowerCase().split(/\s*[|,]\s*/).filter((w) => w);
		const bad = words.filter((w) => !(CELL_TYPES as readonly string[]).includes(w));
		if (bad.length > 0) throw new Error(`unknown type ${bad.join(", ")} — use ${CELL_TYPES.join(", ")}`);
		const set = new Set(words as CellTypeWord[]);
		test = (c) =>
			set.has(c.type) || (c.formula ? set.has("formula") : set.has("constant"));
	} else {
		const re = compilePattern(arg);
		test = field === "format" ? (c) => re.test(c.format) : (c) => re.test(c.value);
	}
	return negate ? (c) => !test(c) : test;
}

/**
 * Filter-box text → a cell filter. One rule per line (blank lines skipped);
 * a cell is filtered out when any rule matches it. A rule is one or more
 * terms joined by ` && ` (all must match):
 *   - `pattern` / `value:pattern` — regex over the raw cached value (number
 *     text as stored, text unquoted, TRUE/FALSE), whole-value match, so `1`
 *     or `Total` is an exact match; `/pattern/flags` searches instead;
 *   - `type:a|b` — cell type is one of number, string, bool, date (a number
 *     with a date/time format), formula (value computed by a formula),
 *     constant (typed or pasted in);
 *   - `format:pattern` — regex over the cell's number format code
 *     (`General`, `0.00%`, `@` = Text, `d-mmm-yy`, …), same matching rules;
 *   - `!` before `type:` / `format:` / `value:` negates the term.
 * e.g. `type:string|date`, `type:number && 0|1`, `!type:number`,
 * `format:/%/`, `type:formula`. Invalid lines are reported in `errors` and
 * skipped.
 */
export function parseCellFilter(text: unknown): { filter: CellFilter | null; rules: number; errors: string[] } {
	const raw = typeof text === "string" ? text : "";
	const rules: CellFilter[][] = [];
	const errors: string[] = [];
	raw.split(/\r?\n/).forEach((line, i) => {
		const t = line.trim();
		if (!t) return;
		try {
			rules.push(t.split(/\s+&&\s+/).map((term) => compileTerm(term.trim())));
		} catch (e) {
			errors.push(`line ${i + 1} (${t}): ${e instanceof Error ? e.message : e}`);
		}
	});
	const filter: CellFilter | null =
		rules.length === 0 ? null : (c) => rules.some((terms) => terms.every((term) => term(c)));
	return { filter, rules: rules.length, errors };
}

export interface ValueLinksResult extends SubflowchartLinksResult {
	/** The canvas's edge-info note (null when the canvas has no file). */
	edgeInfoPath: string | null;
	/** Whether the edge-info note was created, changed or trashed. */
	edgeInfoChanged: boolean;
	/** Distinct values shared by at least two embedded canvases. */
	sharedValues: number;
	/** Cells left out by the filter. */
	filteredCells: number;
}

/** Sheets an embedded canvas covers: `[xmlPath, sheet name]`, with its package. */
async function sheetsOf(
	app: App,
	node: EmbeddedCanvas,
	infoCache: Map<string, Promise<WorkbookInfo | null>>,
): Promise<{ pkgPath: string; sheets: { xmlPath: string; name: string }[] }> {
	const pkgPath = node.identity.kind === "workbook" ? node.identity.path : node.identity.path.replace(/\/xl\/.*$/, "");
	let p = infoCache.get(pkgPath);
	if (!p) {
		const folder = app.vault.getAbstractFileByPath(pkgPath);
		p = folder instanceof TFolder ? loadWorkbookInfo(app, { folder, name: folder.name, path: pkgPath }, null) : Promise.resolve(null);
		infoCache.set(pkgPath, p);
	}
	const info = await p;
	const all = info?.sheets ?? [];
	const sheets =
		node.identity.kind === "workbook" ? all : all.filter((s) => s.xmlPath === node.identity.path);
	if (node.identity.kind === "sheet" && sheets.length === 0) {
		sheets.push({ xmlPath: node.identity.path, name: node.identity.path.split("/").pop() ?? "", index: 0, hidden: false });
	}
	return { pkgPath, sheets: sheets.map((s) => ({ xmlPath: s.xmlPath, name: s.name })) };
}

function cellList(cells: string[]): string {
	const shown = cells.slice(0, MAX_VALUE_CELLS).join(", ");
	return cells.length > MAX_VALUE_CELLS ? `${shown} +${cells.length - MAX_VALUE_CELLS}` : shown;
}

export async function generateValueLinks(
	app: App,
	canvas: any,
	selectedIds: Set<string>,
	filter: CellFilter | null,
	onProgress?: (msg: string) => void,
	embedSize = parseEmbedSize(undefined),
	pruneToSystemTrash = false,
): Promise<ValueLinksResult> {
	const data = canvas.getData();
	const { embedded, fileNodeIds } = await collectEmbedded(app, data, selectedIds);
	let filteredCells = 0;
	const drop = filter
		? (c: CellFacts): boolean => {
				const hit = filter(c);
				if (hit) filteredCells++;
				return hit;
			}
		: undefined;
	const infoCache = new Map<string, Promise<WorkbookInfo | null>>();
	const sharedCache = new Map<string, Promise<string[]>>();
	const formatsCache = new Map<string, Promise<CellFormat[]>>();
	const valuesCache = new Map<string, Promise<Map<string, string[]>>>();

	// value key → per embedded node, its cells (sheet-qualified on workbook nodes).
	const byValue = new Map<string, Map<EmbeddedCanvas, string[]>>();
	/** Per node: its package and a display name (`Workbook` / `Workbook ▸ Sheet`). */
	const about = new Map<EmbeddedCanvas, { pkgPath: string; name: string }>();
	let i = 0;
	for (const node of embedded) {
		onProgress?.(`reading cell values… ${++i}/${embedded.length}`);
		const { pkgPath, sheets } = await sheetsOf(app, node, infoCache);
		const pkgName = pkgPath.split("/").pop() ?? pkgPath;
		about.set(node, {
			pkgPath,
			name: node.identity.kind === "sheet" && sheets[0] ? `${pkgName} ▸ ${sheets[0].name}` : pkgName,
		});
		let sp = sharedCache.get(pkgPath);
		if (!sp) sharedCache.set(pkgPath, (sp = loadSharedStrings(app, pkgPath)));
		const shared = await sp;
		let fp = formatsCache.get(pkgPath);
		if (!fp) formatsCache.set(pkgPath, (fp = filter ? loadCellFormats(app, pkgPath) : Promise.resolve([])));
		const formats = await fp;
		for (const sheet of sheets) {
			let vp = valuesCache.get(sheet.xmlPath);
			if (!vp) valuesCache.set(sheet.xmlPath, (vp = readSheetValues(app, sheet.xmlPath, shared, formats, drop)));
			const values = await vp;
			const prefix = node.identity.kind === "workbook" ? `${quoteSheet(sheet.name)}!` : "";
			for (const [key, cells] of values) {
				let per = byValue.get(key);
				if (!per) byValue.set(key, (per = new Map()));
				const list = per.get(node);
				const qualified = prefix ? cells.map((c) => prefix + c) : cells;
				if (list) list.push(...qualified);
				else per.set(node, [...qualified]);
			}
			await new Promise((r) => setTimeout(r, 0));
		}
	}

	onProgress?.("matching values…");
	const pairs = new Map<string, { a: EmbeddedCanvas; b: EmbeddedCanvas; lines: { rank: number; len: number; text: string }[] }>();
	let sharedValues = 0;
	for (const [key, per] of byValue) {
		if (per.size < 2) continue;
		const nodes = [...per.keys()].sort((x, y) => x.nodeId.localeCompare(y.nodeId));
		let any = false;
		const total = [...per.values()].reduce((s, c) => s + c.length, 0);
		for (let x = 0; x < nodes.length; x++) {
			for (let y = x + 1; y < nodes.length; y++) {
				const a = nodes[x];
				const b = nodes[y];
				if (contains(a, b) || contains(b, a)) continue;
				any = true;
				const pk = `${a.nodeId}<->${b.nodeId}`;
				let p = pairs.get(pk);
				if (!p) pairs.set(pk, (p = { a, b, lines: [] }));
				const display = valueKeyDisplay(key);
				p.lines.push({ rank: total, len: display.length, text: `${display}: ${cellList(per.get(a)!)} ↔ ${cellList(per.get(b)!)}` });
			}
		}
		if (any) sharedValues++;
	}

	onProgress?.("writing edge info…");
	const canvasPath: string | null = canvas?.view?.file?.path ?? null;
	const infoPath = canvasPath ? edgeInfoPathFor(canvasPath) : null;
	const sections = new Map<string, EdgeInfoSection>();
	const wanted = new Map<string, any>();
	for (const { a, b, lines } of pairs.values()) {
		// Rarest values first (a value found in few cells is the likeliest copy/paste), longer ones before short.
		lines.sort((p, q) => p.rank - q.rank || q.len - p.len || p.text.localeCompare(q.text));
		const shown = lines.slice(0, MAX_VALUE_LINES).map((l) => l.text);
		if (lines.length > MAX_VALUE_LINES) shown.push(`… +${lines.length - MAX_VALUE_LINES} more shared values`);
		const id = edgeId("xvalue", a.nodeId, b.nodeId);
		const summary = `${lines.length} shared value(s)`;
		let label: string;
		if (infoPath) {
			const heading = edgeInfoHeading(`${about.get(a)!.name} ↔ ${about.get(b)!.name}`, "xv", id);
			sections.set(sectionKey("xv", id), {
				heading,
				lines: [
					`${summary} between ${canvasLink(a.file)} and ${canvasLink(b.file)}:`,
					"",
					...shown.map((t) => `- ${codeSpan(t)}`),
				],
			});
			label = edgeInfoLabel(infoPath, heading, summary, embedSize);
		} else {
			label = `${summary}\n${shown.join("\n")}`;
		}
		wanted.set(id, {
			fromNode: a.nodeId,
			toNode: b.nodeId,
			fromEnd: "none",
			toEnd: "none",
			color: "6",
			styleAttributes: { path: "dotted" },
			label,
			...sidesFor(a, b),
		});
	}

	// Sections of generated value edges between the selected nodes that this run
	// doesn't rewrite are dropped (same scope applyEdges removes edges in).
	let edgeInfoChanged = false;
	if (canvasPath) {
		const generated = new Set([...generatedEdgeIds("xvalue", fileNodeIds)].map((id) => sectionKey("xv", id)));
		const w = await writeEdgeInfo(app, canvasPath, sections, (key) => generated.has(key), pruneToSystemTrash);
		edgeInfoChanged = w.changed;
	}

	const r = applyEdges(canvas, data, fileNodeIds, "xvalue", wanted, embedded.length);
	return { ...r, sharedValues, filteredCells, edgeInfoPath: infoPath, edgeInfoChanged };
}

function canvasLink(path: string): string {
	const name = (path.split("/").pop() ?? path).replace(/\.canvas$/, "");
	return `[[${path}|${name.replace(/[|\]]/g, "-")}]]`;
}


// ---------- menu ----------

/**
 * Adds the items to the canvas selection menu. Right-clicking the canvas
 * background clears the selection before its menu opens, so the selection
 * menu is the only one that knows which nodes were picked; Obsidian triggers
 * `canvas:selection-menu` (menu, canvas) while building it.
 */
export function setupSubflowchartLinksMenu(plugin: CodeFilesPlugin): void {
	plugin.registerEvent(
		(plugin.app.workspace as any).on("canvas:selection-menu", (menu: Menu, canvas: any) => {
			try {
				addSubflowchartLinksItem(plugin, menu, canvas);
			} catch (e) {
				console.error("vscode-editor: failed to add subflowchart link items", e);
			}
		}),
	);
}

function selectedNodeIds(canvas: any): Set<string> {
	const ids = new Set<string>();
	for (const item of canvas?.selection ?? []) {
		// The selection holds edges too; keep nodes only.
		if (item?.id && canvas.nodes?.get?.(item.id) === item) ids.add(item.id);
	}
	return ids;
}

const NOT_ENOUGH_SELECTED =
	"vscode-editor: fewer than two of the selected nodes are generated workbook/sheet sub-flowchart canvases — select at least two.";

export function addSubflowchartLinksItem(plugin: CodeFilesPlugin, menu: Menu, canvas: any): void {
	if (!canvas) return;
	// Captured now: the selection can change before an item is clicked.
	const selected = selectedNodeIds(canvas);
	if (selected.size < 2) return;

	const runFormula = async () => {
		try {
			const r = await generateSubflowchartLinks(plugin.app, canvas, selected);
			(plugin as any).lastSubflowchartLinks = r;
			if (r.embedded < 2) {
				new Notice(NOT_ENOUGH_SELECTED);
				return;
			}
			new Notice(
				`vscode-editor: ${r.links} subflowchart link(s) between ${r.embedded} selected canvas(es) ` +
					`(${r.added} added, ${r.updated} updated, ${r.removed} removed).`,
			);
		} catch (e) {
			console.error("vscode-editor: generate subflowchart links failed", e);
			new Notice(`vscode-editor: generating subflowchart links failed — ${e instanceof Error ? e.message : e}`);
		}
	};
	const runValues = async (filter: CellFilter | null) => {
		const progress = new Notice("vscode-editor: reading cell values…", 0);
		try {
			const r = await generateValueLinks(
				plugin.app,
				canvas,
				selected,
				filter,
				(m) => progress.setMessage(`vscode-editor: ${m}`),
				parseEmbedSize(plugin.settings.edgeLabelEmbedSize),
				plugin.settings.pruneToSystemTrash,
			);
			(plugin as any).lastSubflowchartLinks = r;
			progress.hide();
			if (r.embedded < 2) {
				new Notice(NOT_ENOUGH_SELECTED);
				return;
			}
			new Notice(
				`vscode-editor: ${r.links} experimental value link(s) from ${r.sharedValues} shared value(s) between ` +
					`${r.embedded} selected canvas(es) (${r.added} added, ${r.updated} updated, ${r.removed} removed; ` +
					`${r.filteredCells} cell(s) filtered out). ` +
					(r.edgeInfoPath && r.links > 0 ? `Details in ${r.edgeInfoPath.split("/").pop()}.` : ""),
			);
		} catch (e) {
			console.error("vscode-editor: generate experimental subflowchart links failed", e);
			new Notice(`vscode-editor: generating experimental links failed — ${e instanceof Error ? e.message : e}`);
		} finally {
			progress.hide();
		}
	};
	const askValues = () => new IgnoreValuesModal(plugin, (filter) => void runValues(filter)).open();

	menu.addItem((item) => {
		item.setTitle(GENERATE_LINKS_TITLE).setIcon("git-fork").setSection("action");
		const anyItem = item as any;
		if (typeof anyItem.setSubmenu === "function") {
			const sub: Menu = anyItem.setSubmenu();
			sub.addItem((s) => s.setTitle(GENERATE_LINKS_TITLE).setIcon("git-fork").onClick(() => void runFormula()));
			sub.addItem((s) => s.setTitle(GENERATE_VALUE_LINKS_TITLE + "…").setIcon("flask-conical").onClick(askValues));
		} else {
			item.onClick(() => void runFormula());
			menu.addItem((s) =>
				s.setTitle(GENERATE_VALUE_LINKS_TITLE + "…").setIcon("flask-conical").setSection("action").onClick(askValues),
			);
		}
	});
}

/**
 * Asks which cells the experimental generator should filter out (syntax in
 * parseCellFilter, summarised in the box), prefilled from the "Experimental
 * link ignored values" setting and saved back to it on Generate. Invalid
 * lines are shown live and block Generate. Ctrl/Cmd+Enter submits.
 */
export class IgnoreValuesModal extends Modal {
	constructor(private plugin: CodeFilesPlugin, private onSubmit: (filter: CellFilter | null) => void) {
		super(plugin.app);
	}

	onOpen(): void {
		const { contentEl } = this;
		this.titleEl.setText(GENERATE_VALUE_LINKS_TITLE);
		contentEl.createEl("p", {
			text: "Cells to filter out — one rule per line; a cell is left out when any rule matches it. Leave empty to link on every shared value.",
		});
		const help = contentEl.createEl("ul", { cls: "setting-item-description" });
		for (const [code, desc] of [
			["1   0|1   -?\d{1,2}", "regex over the cached value, whole-value match (value:… is the same)"],
			["/total/i", "slashes = partial match, with flags"],
			["type:string|date", "cell type: number, string, bool, date, formula, constant"],
			["format:/%/   format:General   format:@", "regex over the number format code (@ = Text)"],
			["type:number && 0|1", "&& joins terms that must all match"],
			["!type:number", "! negates a type:/format:/value: term — here: keep numbers only"],
		]) {
			const li = help.createEl("li");
			li.createEl("code", { text: code });
			li.appendText(` — ${desc}`);
		}
		const area = contentEl.createEl("textarea");
		area.value = this.plugin.settings.experimentalLinkIgnoredValues ?? "";
		area.rows = 10;
		area.placeholder = "0\n1\nTRUE|FALSE\n/^total/i";
		area.spellcheck = false;
		area.style.width = "100%";
		area.style.fontFamily = "var(--font-monospace)";
		const status = contentEl.createDiv({ cls: "setting-item-description" });
		status.style.whiteSpace = "pre-wrap";

		let generate: HTMLButtonElement | null = null;
		const validate = (): { filter: CellFilter | null } | null => {
			const { filter, rules, errors } = parseCellFilter(area.value);
			status.setText(errors.length > 0 ? `Invalid line(s):\n${errors.join("\n")}` : `${rules} rule(s).`);
			status.style.color = errors.length > 0 ? "var(--text-error)" : "";
			if (generate) generate.disabled = errors.length > 0;
			return errors.length > 0 ? null : { filter };
		};
		const submit = async () => {
			const ok = validate();
			if (!ok) return;
			if (this.plugin.settings.experimentalLinkIgnoredValues !== area.value) {
				this.plugin.settings.experimentalLinkIgnoredValues = area.value;
				await this.plugin.saveSettings();
			}
			this.close();
			this.onSubmit(ok.filter);
		};
		area.addEventListener("input", () => validate());
		area.addEventListener("keydown", (e) => {
			if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
				e.preventDefault();
				void submit();
			}
		});

		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
			.addButton((b) => {
				generate = b.buttonEl;
				b.setButtonText("Generate").setCta().onClick(() => void submit());
			});
		validate();
		window.setTimeout(() => area.focus(), 0);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
