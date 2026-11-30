import { App, TFile, TFolder } from "obsidian";

/**
 * Expanded Excel workbooks → "which sheet reads which" model.
 *
 * The planning vault stores every .xlsx/.xlsm as its unzipped OOXML package:
 * a folder `<Workbook>/` holding `xl/workbook.xml`, `xl/worksheets/sheetN.xml`,
 * … (see the vault's `expand-workbooks.ps1`). Such a folder is a **workbook
 * package**; its sheets are the nodes of the dependency graph. A sheet B
 * *reads from* a sheet A when a formula on B references A through
 *
 * - a sheet-qualified ref: `Production!E32`, `'Weekly Plan'!A1:B9`, 3-D
 *   `Jan:Mar!B2` (both end sheets);
 * - an external ref `[1]Production!AD12` / `'[1]Weekly Plan'!A1`: `[n]` is the
 *   n-th `<externalReference>` of workbook.xml → `externalLinkN.xml`, whose
 *   rels name the linked file (a network path that never exists in the
 *   vault) — resolved **by file name** to a workbook package in the vault,
 *   the one sharing the longest folder prefix with the reader;
 * - a structured table ref `Table1[Col]` (the table → sheet map comes from
 *   each sheet's rels → `xl/tables/tableN.xml`), also `[n]!Table1[…]`;
 * - a defined name (`<definedName>`; sheet-local names win over global ones),
 *   followed into the sheets its refers-to formula names, also `[n]!Name`;
 * - a pivot table on B whose pivot cache's `<worksheetSource>` is on A.
 *
 * `INDIRECT(…)` targets cannot be known statically — counted, not traced.
 * External refs whose file has no package in the vault are counted per file.
 *
 * Formula cells are read with regexes straight off the (single-line) sheet
 * xml: only formula *masters* carry text (`<f t="shared" si="0"/>` children
 * share the master's, and the master's `ref` range covers them). Cells whose
 * formulas are the same once made position-independent (R1C1 form — a
 * formula dragged down a column) are one **read group** with a compressed
 * range (`D18:D40`): on the planning vault 707k cross-sheet formula cells
 * become a median of 3 groups per sheet pair.
 */

export interface WorkbookPackage {
	folder: TFolder;
	/** Display name = package folder name (`KFC 261019`). */
	name: string;
	path: string;
}

export interface SheetInfo {
	name: string;
	/** Vault path of the worksheet xml. */
	xmlPath: string;
	/** 0-based position in workbook.xml `<sheets>` (what `localSheetId` refers to). */
	index: number;
	hidden: boolean;
}

interface DefinedName {
	name: string;
	lower: string;
	localSheet: number | null;
	refersTo: string;
}

interface TableInfo {
	name: string;
	sheet: SheetInfo;
	ref: string;
}

interface ExternalBook {
	/** Linked file name (`KFC 261012.xlsx`). */
	fileName: string;
	resolved: WorkbookPackage | null;
}

export interface WorkbookInfo {
	pkg: WorkbookPackage;
	sheets: SheetInfo[];
	sheetByLower: Map<string, SheetInfo>;
	tables: Map<string, TableInfo>;
	names: DefinedName[];
	/** Index n-1 ↔ `[n]` in formulas. */
	externals: (ExternalBook | null)[];
	/** Original workbook file next to the package (`KFC 261019.xlsx`), if any. */
	originalFile: TFile | null;
}

/** The sheet a read points at. */
export interface SourceRef {
	workbookPath: string;
	workbookName: string;
	sheetName: string;
	xmlPath: string;
}

export interface ReadGroup {
	/** Compressed cell ranges, `D18:D40, F18:F40` (`+N` past a few ranges). */
	cells: string;
	cellCount: number;
	/** Display formula of the group's first cell, `=Production!E32` (`[n]` → `[file name]`). */
	formula: string;
	kind: "formula" | "pivot";
}

export interface SheetReads {
	source: SourceRef;
	/** Source lies in another workbook. */
	external: boolean;
	groups: ReadGroup[];
}

export interface SheetAnalysis {
	sheet: SheetInfo;
	formulaCount: number;
	reads: SheetReads[];
	indirectCount: number;
	/** Unresolvable external targets (`file.xlsx` or `file.xlsx!Sheet`) → formula cells. */
	unresolved: Map<string, number>;
	dimension: string;
}

export interface WorkbookAnalysis {
	info: WorkbookInfo;
	sheets: SheetAnalysis[];
}

export interface WorkbookModel {
	root: TFolder;
	workbooks: WorkbookAnalysis[];
	/** Every analysed workbook by package path (in scope and, for pointers, outside consumers). */
	byPath: Map<string, WorkbookAnalysis>;
}

// ---------- package discovery ----------

/** Output folder of the workbook flowcharts — never scanned for packages. */
export const WORKBOOK_FLOWCHARTS_DIR = "workbook-flowcharts";

export function isWorkbookPackage(folder: TFolder): boolean {
	const xl = folder.children.find((c) => c instanceof TFolder && c.name === "xl");
	if (!(xl instanceof TFolder)) return false;
	if (xl.children.some((c) => c instanceof TFile && c.name === "workbook.xml")) return true;
	// When on-demand indexing skips registering `.xml` at startup,
	// `xl/workbook.xml` is not in `xl.children`; every xlsx/xlsm package still
	// has an `xl/worksheets` subfolder.
	return xl.children.some((c) => c instanceof TFolder && c.name === "worksheets");
}

function skipDir(folder: TFolder): boolean {
	return folder.name.startsWith(".") || folder.name === WORKBOOK_FLOWCHARTS_DIR || folder.name === "node_modules";
}

/** Every workbook package under `folder` (not descending into packages), sorted by path. */
export function collectWorkbookPackages(folder: TFolder): WorkbookPackage[] {
	const out: WorkbookPackage[] = [];
	const walk = (dir: TFolder) => {
		if (isWorkbookPackage(dir)) {
			out.push({ folder: dir, name: dir.name, path: dir.path });
			return;
		}
		for (const c of dir.children) if (c instanceof TFolder && !skipDir(c)) walk(c);
	};
	walk(folder);
	out.sort((a, b) => a.path.localeCompare(b.path));
	return out;
}

/** Cheap check for menus: does `folder` hold (or is it) a workbook package? Stops at the first hit. */
export function containsWorkbookPackage(folder: TFolder): boolean {
	if (isWorkbookPackage(folder)) return true;
	for (const c of folder.children) if (c instanceof TFolder && !skipDir(c) && containsWorkbookPackage(c)) return true;
	return false;
}

/** The workbook package `path` lies in (the package itself counts), or null. */
export function packageContaining(app: App, path: string): TFolder | null {
	let f = app.vault.getAbstractFileByPath(path);
	if (f instanceof TFile) f = f.parent;
	while (f instanceof TFolder && f.path !== "/") {
		if (isWorkbookPackage(f)) return f;
		f = f.parent;
	}
	return null;
}

// ---------- small xml helpers ----------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXml(s: string): string {
	if (s.indexOf("&") < 0) return s;
	return s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (all, e: string) => {
		if (e[0] === "#") return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
		return ENTITIES[e] ?? all;
	});
}

function attrs(tag: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const m of tag.matchAll(/([\w:]+)="([^"]*)"/g)) out[m[1]] = decodeXml(m[2]);
	return out;
}

function dirOf(path: string): string {
	const i = path.lastIndexOf("/");
	return i < 0 ? "" : path.slice(0, i);
}

/** Resolves a relationship target against the part's folder (package-absolute `/xl/…` targets too). */
function resolvePart(pkgPath: string, partDir: string, target: string): string {
	if (target.startsWith("/")) return `${pkgPath}${target}`;
	const segs = partDir.split("/");
	for (const s of target.split("/")) {
		if (s === "..") segs.pop();
		else if (s !== "." && s !== "") segs.push(s);
	}
	return segs.join("/");
}

interface Rel {
	id: string;
	type: string;
	target: string;
	external: boolean;
}

async function readText(app: App, path: string): Promise<string | null> {
	try {
		if (!(await app.vault.adapter.exists(path))) return null;
		return await app.vault.adapter.read(path);
	} catch {
		return null;
	}
}

/** Relationships of the part at `partPath` (`dir/_rels/name.rels`). */
async function readRels(app: App, partPath: string): Promise<Rel[]> {
	const dir = dirOf(partPath);
	const name = partPath.slice(dir.length + 1);
	const text = await readText(app, `${dir}/_rels/${name}.rels`);
	if (!text) return [];
	const out: Rel[] = [];
	for (const m of text.matchAll(/<Relationship\b([^>]*?)\/?>/g)) {
		const a = attrs(m[1]);
		if (!a.Id || !a.Target) continue;
		out.push({ id: a.Id, type: a.Type ?? "", target: a.Target, external: a.TargetMode === "External" });
	}
	return out;
}

// ---------- A1 helpers ----------

export function colToNum(col: string): number {
	let n = 0;
	for (const ch of col.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
	return n;
}

export function numToCol(n: number): string {
	let s = "";
	while (n > 0) {
		const r = (n - 1) % 26;
		s = String.fromCharCode(65 + r) + s;
		n = Math.floor((n - 1) / 26);
	}
	return s;
}

interface Rect {
	c1: number;
	r1: number;
	c2: number;
	r2: number;
}

function parseRange(ref: string): Rect | null {
	const m = /^\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/.exec(ref);
	if (!m) return null;
	const c1 = colToNum(m[1]);
	const r1 = Number(m[2]);
	const c2 = m[3] ? colToNum(m[3]) : c1;
	const r2 = m[4] ? Number(m[4]) : r1;
	return { c1: Math.min(c1, c2), r1: Math.min(r1, r2), c2: Math.max(c1, c2), r2: Math.max(r1, r2) };
}

function rectText(r: Rect): string {
	const a = `${numToCol(r.c1)}${r.r1}`;
	return r.c1 === r.c2 && r.r1 === r.r2 ? a : `${a}:${numToCol(r.c2)}${r.r2}`;
}

function rectCells(r: Rect): number {
	return (r.c2 - r.c1 + 1) * (r.r2 - r.r1 + 1);
}

/** Merges rectangles: vertical runs per column span first, then side-by-side equal row spans. */
function mergeRects(rects: Rect[]): Rect[] {
	const byCol = [...rects].sort((a, b) => a.c1 - b.c1 || a.c2 - b.c2 || a.r1 - b.r1);
	const v: Rect[] = [];
	for (const r of byCol) {
		const last = v[v.length - 1];
		if (last && last.c1 === r.c1 && last.c2 === r.c2 && r.r1 <= last.r2 + 1) last.r2 = Math.max(last.r2, r.r2);
		else v.push({ ...r });
	}
	const byRow = v.sort((a, b) => a.r1 - b.r1 || a.r2 - b.r2 || a.c1 - b.c1);
	const h: Rect[] = [];
	for (const r of byRow) {
		const last = h[h.length - 1];
		if (last && last.r1 === r.r1 && last.r2 === r.r2 && r.c1 <= last.c2 + 1) last.c2 = Math.max(last.c2, r.c2);
		else h.push({ ...r });
	}
	return h.sort((a, b) => a.r1 - b.r1 || a.c1 - b.c1);
}

/** `D18:D40, F18:F40` — at most `max` ranges, then `+N`. */
function rangesText(rects: Rect[], max = 3): string {
	const parts = rects.slice(0, max).map(rectText);
	if (rects.length > max) parts.push(`+${rects.length - max}`);
	return parts.join(", ");
}

/** Position-independent form of `formula` at `cell` (relative refs → offsets), for grouping dragged formulas. */
function r1c1Key(formula: string, cell: Rect): string {
	return formula.replace(
		/("(?:[^"]|"")*")|(?<![A-Za-z0-9_.])(\$?)([A-Z]{1,3})(\$?)(\d{1,7})(?![\w(![])/g,
		(all, str: string, dc: string, c: string, dr: string, r: string) => {
			if (str) return str;
			const col = dc ? `C${colToNum(c)}` : `C[${colToNum(c) - cell.c1}]`;
			const row = dr ? `R${r}` : `R[${Number(r) - cell.r1}]`;
			return row + col;
		},
	);
}

// ---------- workbook info ----------

/** Linked file name of an external link target (`file:///S:\x\KFC%20261012.xlsx` → `KFC 261012.xlsx`). */
function linkedFileName(target: string): string {
	let t = target;
	try {
		t = decodeURIComponent(t);
	} catch {
		// keep raw
	}
	const seg = t.split(/[\\/]/).filter((s) => s);
	return seg[seg.length - 1] ?? t;
}

function stripExt(name: string): string {
	return name.replace(/\.(xlsx|xlsm|xlsb|xls|xltx|xltm)$/i, "").trim();
}

/** Every workbook package in the vault by lowercased name (for resolving external links by file name). */
export class WorkbookIndex {
	private byName = new Map<string, WorkbookPackage[]>();
	readonly all: WorkbookPackage[];

	constructor(app: App) {
		this.all = collectWorkbookPackages(app.vault.getRoot());
		for (const p of this.all) {
			const k = p.name.trim().toLowerCase();
			const list = this.byName.get(k);
			if (list) list.push(p);
			else this.byName.set(k, [p]);
		}
	}

	/** The package named like `fileName`, nearest to `fromPath` (longest shared folder prefix). */
	resolve(fileName: string, fromPath: string): WorkbookPackage | null {
		const cands = this.byName.get(stripExt(fileName).toLowerCase());
		if (!cands || cands.length === 0) return null;
		const from = fromPath.split("/");
		let best: WorkbookPackage | null = null;
		let bestScore = -1;
		for (const c of cands) {
			const segs = c.path.split("/");
			let i = 0;
			while (i < segs.length && i < from.length && segs[i] === from[i]) i++;
			if (i > bestScore) {
				best = c;
				bestScore = i;
			}
		}
		return best;
	}
}

const REL_WORKSHEET = /\/worksheet$/;

export async function loadWorkbookInfo(app: App, pkg: WorkbookPackage, index: WorkbookIndex | null): Promise<WorkbookInfo | null> {
	const wbPath = `${pkg.path}/xl/workbook.xml`;
	const wbXml = await readText(app, wbPath);
	if (!wbXml) return null;
	const rels = await readRels(app, wbPath);
	const relById = new Map(rels.map((r) => [r.id, r]));

	const sheets: SheetInfo[] = [];
	let i = 0;
	for (const m of wbXml.matchAll(/<sheet\b([^>]*?)\/?>/g)) {
		const a = attrs(m[1]);
		const idx = i++;
		const rel = relById.get(a["r:id"] ?? "");
		if (!rel || !REL_WORKSHEET.test(rel.type)) continue; // chartsheets, dialog sheets
		sheets.push({
			name: a.name ?? `Sheet${idx + 1}`,
			xmlPath: resolvePart(pkg.path, `${pkg.path}/xl`, rel.target),
			index: idx,
			hidden: a.state === "hidden" || a.state === "veryHidden",
		});
	}
	const sheetByLower = new Map(sheets.map((s) => [s.name.toLowerCase(), s]));

	const names: DefinedName[] = [];
	for (const m of wbXml.matchAll(/<definedName\b([^>]*)>([^<]*)<\/definedName>/g)) {
		const a = attrs(m[1]);
		if (!a.name || a.name.startsWith("_xlnm.")) continue;
		names.push({
			name: a.name,
			lower: a.name.toLowerCase(),
			localSheet: a.localSheetId !== undefined ? Number(a.localSheetId) : null,
			refersTo: decodeXml(m[2]),
		});
	}

	const externals: (ExternalBook | null)[] = [];
	for (const m of wbXml.matchAll(/<externalReference\b([^>]*?)\/?>/g)) {
		const rel = relById.get(attrs(m[1])["r:id"] ?? "");
		if (!rel) {
			externals.push(null);
			continue;
		}
		const linkPath = resolvePart(pkg.path, `${pkg.path}/xl`, rel.target);
		const linkRels = await readRels(app, linkPath);
		// Prefer the relative target (rId1 is usually the plain file name); any path works — only the name is used.
		const pathRel = linkRels.find((r) => /externalLinkPath$/i.test(r.type)) ?? linkRels[0];
		if (!pathRel) {
			externals.push(null);
			continue;
		}
		const fileName = linkedFileName(pathRel.target);
		externals.push({ fileName, resolved: index ? index.resolve(fileName, pkg.path) : null });
	}

	const tables = new Map<string, TableInfo>();
	for (const sheet of sheets) {
		for (const rel of await readRels(app, sheet.xmlPath)) {
			if (!/\/table$/.test(rel.type)) continue;
			const tXml = await readText(app, resolvePart(pkg.path, dirOf(sheet.xmlPath), rel.target));
			const m = tXml ? /<table\b([^>]*)>/.exec(tXml) : null;
			if (!m) continue;
			const a = attrs(m[1]);
			const name = a.displayName ?? a.name;
			if (name) tables.set(name.toLowerCase(), { name, sheet, ref: a.ref ?? "" });
		}
	}

	const parent = pkg.folder.parent;
	const originalFile =
		(parent?.children.find(
			(c) => c instanceof TFile && /^xl/i.test(c.extension) && stripExt(c.name).toLowerCase() === pkg.name.trim().toLowerCase(),
		) as TFile | undefined) ?? null;

	return { pkg, sheets, sheetByLower, tables, names, externals, originalFile };
}

// ---------- reference extraction ----------

/** What one formula reads: source sheets (keyed by xml path) plus unresolved externals / INDIRECT. */
interface FormulaRefs {
	sources: Map<string, SourceRef>;
	unresolved: string[];
	indirect: boolean;
}

/**
 * Sheet-qualified references: `'quoted name'!`, `[n]Name!`, `Name!`, `A:B!` (3-D).
 * The lookbehind keeps `x.Sheet!`/`Tab]Sheet!` look-alikes out.
 */
const SHEET_REF_RE =
	/(?<![A-Za-z0-9_.\]'\u00C0-\uFFFF])(?:'((?:[^']|'')+)'|((?:\[\d+\])?[A-Za-z_\u00C0-\uFFFF][A-Za-z0-9_.\u00C0-\uFFFF]*(?::[A-Za-z_\u00C0-\uFFFF][A-Za-z0-9_.\u00C0-\uFFFF]*)?))!/g;

/** `[n]!Name` — a defined name or table of external workbook n. */
const EXT_NAME_RE = /\[(\d+)\]!([A-Za-z_\u00C0-\uFFFF][A-Za-z0-9_.\u00C0-\uFFFF]*)/g;

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

class RefResolver {
	private tableRe: RegExp | null;
	private nameRe: RegExp | null;
	private extInfo = new Map<string, WorkbookInfo | null>();

	constructor(
		private app: App,
		private wb: WorkbookInfo,
		private index: WorkbookIndex,
		private infoCache: Map<string, Promise<WorkbookInfo | null>>,
	) {
		const tableNames = [...wb.tables.values()].map((t) => escapeRe(t.name));
		this.tableRe = tableNames.length
			? new RegExp(`(?<![A-Za-z0-9_.!\\]])(${tableNames.join("|")})\\[`, "gi")
			: null;
		const names = [...new Set(wb.names.map((n) => escapeRe(n.name)))];
		this.nameRe = names.length
			? new RegExp(`(?<![A-Za-z0-9_.!'\\]\\[\\\\])(${names.join("|")})(?![A-Za-z0-9_.(!'\\[])`, "gi")
			: null;
	}

	/** Loads the external workbooks this workbook links to (once), so their sheets can be resolved. */
	async prepare(): Promise<void> {
		for (const ext of this.wb.externals) {
			if (!ext?.resolved || this.extInfo.has(ext.resolved.path)) continue;
			this.extInfo.set(ext.resolved.path, await workbookInfoCached(this.app, ext.resolved, this.index, this.infoCache));
		}
	}

	private source(info: WorkbookInfo, sheet: SheetInfo): SourceRef {
		return { workbookPath: info.pkg.path, workbookName: info.pkg.name, sheetName: sheet.name, xmlPath: sheet.xmlPath };
	}

	private addSheet(out: FormulaRefs, info: WorkbookInfo | null, sheetName: string, unresolvedLabel: string): void {
		const s = info?.sheetByLower.get(sheetName.toLowerCase());
		if (info && s) out.sources.set(s.xmlPath, this.source(info, s));
		// An unknown sheet of this very workbook is a look-alike, not a lost link.
		else if (unresolvedLabel) out.unresolved.push(unresolvedLabel);
	}

	/** `[n]` → the external workbook info (null when unresolved), plus its display file name. */
	private external(n: number): { info: WorkbookInfo | null; fileName: string } {
		const ext = this.wb.externals[n - 1];
		if (!ext) return { info: null, fileName: `[${n}]` };
		return { info: ext.resolved ? this.extInfo.get(ext.resolved.path) ?? null : null, fileName: ext.fileName };
	}

	extract(formula: string, readerIndex: number, depth = 0): FormulaRefs {
		const out: FormulaRefs = { sources: new Map(), unresolved: [], indirect: false };
		// String literals never hold references.
		const f = formula.replace(/"(?:[^"]|"")*"/g, '""');
		if (/\bINDIRECT\s*\(/i.test(f)) out.indirect = true;

		for (const m of f.matchAll(SHEET_REF_RE)) {
			let body = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2];
			let info: WorkbookInfo | null = this.wb;
			let fileName = "";
			const br = /^(?:.*[\\/])?\[([^\]]+)\](.*)$/.exec(body);
			if (br) {
				body = br[2];
				if (/^\d+$/.test(br[1])) {
					const e = this.external(Number(br[1]));
					info = e.info;
					fileName = e.fileName;
				} else {
					fileName = br[1];
					const pkg = this.index.resolve(fileName, this.wb.pkg.path);
					info = pkg ? this.extInfo.get(pkg.path) ?? null : null;
				}
			}
			for (const name of body.split(":")) {
				if (!name) continue;
				this.addSheet(out, info, name, fileName ? (info ? `${fileName}!${name}` : fileName) : "");
			}
		}

		for (const m of f.matchAll(EXT_NAME_RE)) {
			const e = this.external(Number(m[1]));
			const target = e.info;
			if (!target) {
				out.unresolved.push(e.fileName);
				continue;
			}
			const lower = m[2].toLowerCase();
			const table = target.tables.get(lower);
			if (table) {
				out.sources.set(table.sheet.xmlPath, this.source(target, table.sheet));
				continue;
			}
			const dn = target.names.find((n) => n.lower === lower && n.localSheet === null);
			if (dn && depth < 2) {
				// Resolve the external name's refers-to inside its own workbook.
				const sub = new RefResolver(this.app, target, this.index, this.infoCache);
				for (const [k, v] of sub.extract(dn.refersTo, -1, depth + 1).sources) out.sources.set(k, v);
			}
		}

		if (this.tableRe && f.indexOf("[") >= 0) {
			for (const m of f.matchAll(this.tableRe)) {
				const t = this.wb.tables.get(m[1].toLowerCase());
				if (t) out.sources.set(t.sheet.xmlPath, this.source(this.wb, t.sheet));
			}
		}

		if (this.nameRe && depth < 2) {
			for (const m of f.matchAll(this.nameRe)) {
				const lower = m[1].toLowerCase();
				const dn =
					this.wb.names.find((n) => n.lower === lower && n.localSheet === readerIndex) ??
					this.wb.names.find((n) => n.lower === lower && n.localSheet === null);
				if (!dn) continue;
				// Unqualified refs inside a sheet-local name point at that sheet.
				const sub = this.extract(dn.refersTo, dn.localSheet ?? readerIndex, depth + 1);
				for (const [k, v] of sub.sources) out.sources.set(k, v);
				out.unresolved.push(...sub.unresolved);
				if (sub.indirect) out.indirect = true;
			}
		}
		return out;
	}

	/** `[n]` → `[file name]`, `_xlfn.` prefixes dropped, leading `=`. */
	display(formula: string): string {
		const f = formula
			.replace(/\[(\d+)\]/g, (all, n: string) => {
				const e = this.wb.externals[Number(n) - 1];
				return e ? `[${e.fileName}]` : all;
			})
			.replace(/_xl(?:fn|ws|pm)\./g, "")
			// Line breaks typed into long formulas (Alt+Enter) → one line.
			.replace(/\s*[\r\n]+\s*/g, " ");
		return `=${f}`;
	}
}

async function workbookInfoCached(
	app: App,
	pkg: WorkbookPackage,
	index: WorkbookIndex,
	cache: Map<string, Promise<WorkbookInfo | null>>,
): Promise<WorkbookInfo | null> {
	let p = cache.get(pkg.path);
	if (!p) {
		p = loadWorkbookInfo(app, pkg, index);
		cache.set(pkg.path, p);
	}
	return p;
}

// ---------- sheet analysis ----------

interface GroupAcc {
	rects: Rect[];
	firstCell: Rect;
	formula: string;
	kind: "formula" | "pivot";
}

/** Longest formula text kept for display (labels, tags, pointer lines). */
const MAX_FORMULA = 240;

function clip(s: string, max = MAX_FORMULA): string {
	return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

const CELL_F_RE = /<c r="([A-Z]{1,3}\d{1,7})"[^>]*?>(?:<f\b([^>]*?)\/>|<f\b([^>]*)>([^<]*)<\/f>)/g;

async function analyzeSheet(app: App, wb: WorkbookInfo, sheet: SheetInfo, refs: RefResolver): Promise<SheetAnalysis> {
	const out: SheetAnalysis = {
		sheet,
		formulaCount: 0,
		reads: [],
		indirectCount: 0,
		unresolved: new Map(),
		dimension: "",
	};
	const xml = await readText(app, sheet.xmlPath);
	if (!xml) return out;
	const dim = /<dimension ref="([^"]+)"/.exec(xml);
	if (dim) out.dimension = dim[1];

	const bySource = new Map<string, { source: SourceRef; groups: Map<string, GroupAcc> }>();
	const add = (src: SourceRef, key: string, rect: Rect, formula: string, kind: "formula" | "pivot") => {
		let s = bySource.get(src.xmlPath);
		if (!s) bySource.set(src.xmlPath, (s = { source: src, groups: new Map() }));
		const g = s.groups.get(key);
		if (g) g.rects.push(rect);
		else s.groups.set(key, { rects: [rect], firstCell: rect, formula, kind });
	};

	for (const m of xml.matchAll(CELL_F_RE)) {
		if (m[2] !== undefined) {
			out.formulaCount++; // shared-formula child: covered by its master's ref range
			continue;
		}
		const fAttrs = m[3] ?? "";
		if (/t="dataTable"/.test(fAttrs)) continue;
		const text = decodeXml(m[4] ?? "");
		if (!text) continue;
		out.formulaCount++;
		const cell = parseRange(m[1])!;
		const refAttr = /\bref="([^"]+)"/.exec(fAttrs);
		const rect = (refAttr && parseRange(refAttr[1])) || cell;
		const r = refs.extract(text, sheet.index);
		if (r.indirect) out.indirectCount += rectCells(rect);
		for (const u of r.unresolved) out.unresolved.set(u, (out.unresolved.get(u) ?? 0) + rectCells(rect));
		if (r.sources.size === 0) continue;
		const key = r1c1Key(text, cell);
		for (const src of r.sources.values()) {
			if (src.xmlPath === sheet.xmlPath) continue;
			add(src, key, rect, clip(refs.display(text)), "formula");
		}
	}

	// Pivot tables on this sheet read their cache's source range.
	for (const rel of await readRels(app, sheet.xmlPath)) {
		if (!/\/pivotTable$/.test(rel.type)) continue;
		const ptPath = resolvePart(wb.pkg.path, dirOf(sheet.xmlPath), rel.target);
		const ptXml = await readText(app, ptPath);
		if (!ptXml) continue;
		const ptName = attrs(/<pivotTableDefinition\b([^>]*)>/.exec(ptXml)?.[1] ?? "").name ?? "PivotTable";
		const loc = parseRange(/<location\b[^>]*?ref="([^"]+)"/.exec(ptXml)?.[1] ?? "") ?? { c1: 1, r1: 1, c2: 1, r2: 1 };
		const cacheRel = (await readRels(app, ptPath)).find((r) => /pivotCacheDefinition$/.test(r.type));
		if (!cacheRel) continue;
		const cacheXml = await readText(app, resolvePart(wb.pkg.path, dirOf(ptPath), cacheRel.target));
		const ws = cacheXml ? /<worksheetSource\b([^>]*?)\/?>/.exec(cacheXml) : null;
		if (!ws) continue;
		const a = attrs(ws[1]);
		let source: string;
		let found: FormulaRefs;
		if (a.sheet) {
			source = `'${a.sheet.replace(/'/g, "''")}'!${a.ref ?? ""}`;
			found = refs.extract(source, sheet.index);
		} else if (a.name) {
			source = a.name;
			const t = wb.tables.get(a.name.toLowerCase());
			found = t
				? { sources: new Map([[t.sheet.xmlPath, { workbookPath: wb.pkg.path, workbookName: wb.pkg.name, sheetName: t.sheet.name, xmlPath: t.sheet.xmlPath }]]), unresolved: [], indirect: false }
				: refs.extract(a.name, sheet.index);
		} else continue;
		for (const src of found.sources.values()) {
			if (src.xmlPath === sheet.xmlPath) continue;
			add(src, `pivot:${ptName}`, loc, `pivot ${ptName} ← ${source}`, "pivot");
		}
	}

	for (const { source, groups } of bySource.values()) {
		const list: ReadGroup[] = [];
		for (const g of groups.values()) {
			const merged = mergeRects(g.rects);
			list.push({
				cells: rangesText(merged),
				cellCount: merged.reduce((a, r) => a + rectCells(r), 0),
				formula: g.formula,
				kind: g.kind,
			});
		}
		list.sort((a, b) => a.cells.localeCompare(b.cells, undefined, { numeric: true }));
		out.reads.push({ source, external: source.workbookPath !== wb.pkg.path, groups: list });
	}
	out.reads.sort((a, b) => a.source.xmlPath.localeCompare(b.source.xmlPath));
	return out;
}

// ---------- cached cell values (experimental value links) ----------

/** `xl/sharedStrings.xml` → string table (rich-text runs joined). */
export async function loadSharedStrings(app: App, pkgPath: string): Promise<string[]> {
	const xml = await readText(app, `${pkgPath}/xl/sharedStrings.xml`);
	if (!xml) return [];
	const out: string[] = [];
	for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
		// Phonetic runs (<rPh>) are furigana, not part of the value.
		const body = m[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, "");
		let s = "";
		for (const t of body.matchAll(/<t\b[^>]*>([^<]*)<\/t>/g)) s += t[1];
		out.push(decodeXml(s));
	}
	return out;
}

/** Number format codes of Excel's built-in ids (ECMA-376 §18.8.30). */
const BUILTIN_FORMATS: Record<number, string> = {
	0: "General", 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00",
	9: "0%", 10: "0.00%", 11: "0.00E+00", 12: "# ?/?", 13: "# ??/??",
	14: "mm-dd-yy", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy",
	18: "h:mm AM/PM", 19: "h:mm:ss AM/PM", 20: "h:mm", 21: "h:mm:ss", 22: "m/d/yy h:mm",
	37: "#,##0 ;(#,##0)", 38: "#,##0 ;[Red](#,##0)", 39: "#,##0.00;(#,##0.00)", 40: "#,##0.00;[Red](#,##0.00)",
	45: "mm:ss", 46: "[h]:mm:ss", 47: "mmss.0", 48: "##0.0E+0", 49: "@",
};
/** Locale-dependent built-in date/time ids (East Asian calendars) with no fixed code. */
const BUILTIN_DATE_IDS = new Set([27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);

/** True when a number format code displays a date and/or time. */
export function isDateFormat(code: string): boolean {
	if (/\[(h+|m+|s+)\]/i.test(code)) return true; // elapsed time
	const bare = code
		.replace(/"[^"]*"/g, "") // literal text
		.replace(/\./g, "") // escaped char
		.replace(/[_*]./g, "") // padding / fill char
		.replace(/\[[^\]]*\]/g, "") // colour, condition, locale
		.replace(/AM\/PM|A\/P/gi, "");
	return /[dmyhs]/i.test(bare.split(";")[0]);
}

export interface CellFormat {
	/** Number format code ("General" when unset). */
	code: string;
	isDate: boolean;
}

/** `xl/styles.xml` → number format per cell style index (a cell's `s` attribute). */
export async function loadCellFormats(app: App, pkgPath: string): Promise<CellFormat[]> {
	const xml = await readText(app, `${pkgPath}/xl/styles.xml`);
	if (!xml) return [];
	const custom = new Map<number, string>();
	for (const m of xml.matchAll(/<numFmt\b([^>]*?)\/?>/g)) {
		const id = /\bnumFmtId="(\d+)"/.exec(m[1])?.[1];
		const code = /\bformatCode="([^"]*)"/.exec(m[1])?.[1];
		if (id !== undefined && code !== undefined) custom.set(Number(id), decodeXml(code));
	}
	const out: CellFormat[] = [];
	const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml)?.[1] ?? "";
	for (const m of xfs.matchAll(/<xf\b([^>]*?)\/?>/g)) {
		const id = Number(/\bnumFmtId="(\d+)"/.exec(m[1])?.[1] ?? 0);
		const code = custom.get(id) ?? BUILTIN_FORMATS[id];
		if (code !== undefined) out.push({ code, isDate: isDateFormat(code) });
		else out.push({ code: `builtin:${id}`, isDate: BUILTIN_DATE_IDS.has(id) });
	}
	return out;
}

const GENERAL_FORMAT: CellFormat = { code: "General", isDate: false };

/** What a cell filter sees of one non-empty, non-error cell. */
export interface CellFacts {
	/** Raw cached value: number text as stored, text unquoted, TRUE/FALSE. */
	value: string;
	/** `date` = a number shown with a date/time format (or an ISO `t="d"` cell). */
	type: "number" | "string" | "bool" | "date";
	/** Number format code of the cell's style ("General" when unstyled; "@" = Text). */
	format: string;
	/** The value is a formula's cached result rather than a typed-in constant. */
	formula: boolean;
	/** Cell address, e.g. `B7`. */
	cell: string;
}

/**
 * Cached value of every non-empty cell on a sheet → its cells. Keys are
 * type-tagged so the number 1 and the text "1" stay apart: `n:<raw>` for
 * numbers and dates (Excel's own serialisation, so equal numbers have equal
 * text), `s:` for text (shared, inline and formula strings), `b:` for
 * booleans. Error values (`#N/A`, …) are skipped, as are cells `drop`
 * returns true for (`formats` from loadCellFormats supplies their format).
 */
export async function readSheetValues(
	app: App,
	xmlPath: string,
	shared: string[],
	formats: CellFormat[] = [],
	drop?: (cell: CellFacts) => boolean,
): Promise<Map<string, string[]>> {
	const out = new Map<string, string[]>();
	const xml = await readText(app, xmlPath);
	if (!xml) return out;
	for (const m of xml.matchAll(/<c r="([A-Z]{1,3}\d{1,7})"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
		const body = m[3];
		if (!body) continue;
		const t = /\bt="(\w+)"/.exec(m[2])?.[1] ?? "n";
		let key: string | null = null;
		if (t === "inlineStr") {
			let s = "";
			for (const x of body.matchAll(/<t\b[^>]*>([^<]*)<\/t>/g)) s += x[1];
			key = s ? `s:${decodeXml(s)}` : null;
		} else {
			const v = /<v>([^<]*)<\/v>/.exec(body)?.[1];
			if (v === undefined || v === "") continue;
			if (t === "s") key = shared[Number(v)] !== undefined && shared[Number(v)] !== "" ? `s:${shared[Number(v)]}` : null;
			else if (t === "str") key = `s:${decodeXml(v)}`;
			else if (t === "b") key = `b:${v === "1" ? "TRUE" : "FALSE"}`;
			else if (t === "e") key = null;
			else key = `n:${v}`;
		}
		if (!key) continue;
		if (drop) {
			const s = /\bs="(\d+)"/.exec(m[2])?.[1];
			const fmt = (s !== undefined ? formats[Number(s)] : undefined) ?? GENERAL_FORMAT;
			const kind = key[0];
			const type: CellFacts["type"] =
				kind === "s" ? "string" : kind === "b" ? "bool" : t === "d" || fmt.isDate ? "date" : "number";
			if (drop({ value: key.slice(2), type, format: fmt.code, formula: /<f[\s>/]/.test(body), cell: m[1] })) continue;
		}
		const list = out.get(key);
		if (list) list.push(m[1]);
		else out.set(key, [m[1]]);
	}
	return out;
}

/** Display form of a value key: numbers bare, text quoted. */
export function valueKeyDisplay(key: string): string {
	const raw = key.slice(2);
	if (key.startsWith("s:")) return `"${raw.length > 80 ? raw.slice(0, 79) + "…" : raw}"`;
	return raw;
}

// ---------- model ----------

export interface BuildWorkbookModelOptions {
	/**
	 * Also analyse workbooks outside `root` that link into it (cheap pre-filter on
	 * their external link file names) — pointer indexes list readers anywhere.
	 */
	includeOutsideReaders?: boolean;
	onProgress?: (done: number, total: number) => void;
}

export async function buildWorkbookModel(
	app: App,
	root: TFolder,
	opts: BuildWorkbookModelOptions = {},
): Promise<WorkbookModel> {
	const index = new WorkbookIndex(app);
	const infoCache = new Map<string, Promise<WorkbookInfo | null>>();
	const inScope = collectWorkbookPackages(root);
	const scopePaths = new Set(inScope.map((p) => p.path));
	const targets = [...inScope];

	if (opts.includeOutsideReaders) {
		for (const pkg of index.all) {
			if (scopePaths.has(pkg.path)) continue;
			const info = await workbookInfoCached(app, pkg, index, infoCache);
			if (info?.externals.some((e) => e?.resolved && isInside(e.resolved.path, root))) targets.push(pkg);
		}
	}

	const model: WorkbookModel = { root, workbooks: [], byPath: new Map() };
	let done = 0;
	for (const pkg of targets) {
		const info = await workbookInfoCached(app, pkg, index, infoCache);
		done++;
		if (!info) continue;
		const refs = new RefResolver(app, info, index, infoCache);
		await refs.prepare();
		const sheets: SheetAnalysis[] = [];
		for (const sheet of info.sheets) {
			sheets.push(await analyzeSheet(app, info, sheet, refs));
			// Keep the UI responsive on multi-hundred-MB scopes.
			await new Promise((r) => setTimeout(r, 0));
		}
		const wa: WorkbookAnalysis = { info, sheets };
		model.byPath.set(pkg.path, wa);
		if (scopePaths.has(pkg.path)) model.workbooks.push(wa);
		opts.onProgress?.(done, targets.length);
	}
	return model;
}

export function isInside(path: string, folder: TFolder): boolean {
	return folder.path === "/" || path === folder.path || path.startsWith(folder.path + "/");
}
