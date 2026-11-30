import { TFolder, normalizePath } from "obsidian";
import CodeFilesPlugin from "./main";
import {
	EdgeSpec,
	NodeSpec,
	buildCanvasData,
	collectCanvasFiles,
	readCanvasTags,
	shortHash,
	stableId,
	subflowchartNodeSpec,
	writeCanvas,
} from "./flowchartCanvas";
import { SheetAnalysis, WORKBOOK_FLOWCHARTS_DIR, WorkbookAnalysis, WorkbookModel, isWorkbookPackage } from "./workbookModel";
import {
	TAG_SHEET,
	TAG_WORKBOOK,
	ReadsTag,
	capLabel,
	readLabelLine,
	readsTagFor,
	sheetIdTag,
	workbookIdTag,
} from "./workbookTags";
import { EdgeInfoSection, codeSpan, edgeInfoHeading, edgeInfoLabel, edgeInfoPathFor, parseEmbedSize, sectionKey, trashEdgeInfo, writeEdgeInfo } from "./edgeInfo";

/**
 * Workbook model → sub-flowchart canvases, two granularities:
 *
 *   <out>/Subflowcharts/<mirrored folders>/<Workbook>_workbook/<Sheet>_sheet.canvas
 *   <out>/Subflowcharts/<mirrored folders>/<Workbook>_workbook/<Workbook>_workbook.canvas
 *
 * with `<out>` = `<root>/workbook-flowcharts` (next to the package when the
 * command ran on a package folder itself — the package stays untouched). The
 * tree is deliberately NOT named `flowcharts/`, so the code flowcharts'
 * aggregate/compose passes never treat it as one of theirs.
 *
 * A **sheet canvas** holds one text card summarising the sheet (links to the
 * sheet xml and the original workbook file, formula counts, what it reads,
 * untraceable INDIRECT / unresolved external refs). Embedding the sheet xml
 * itself is avoided on purpose — they are single-line files up to ~56 MB.
 * A **workbook canvas** embeds its sheet canvases; an edge A → B means "sheet
 * B reads from sheet A". B's cells and formulas (`D18:D40: =Production!E32`, one
 * line per read group) go into `<Wb>_workbook-edge-info.md` next to the workbook
 * canvas, one section per edge (edgeInfo.ts), and the edge label is a sync embed
 * of that section sized by the `edgeLabelEmbedSize` setting.
 *
 * Reads are recorded as tags (see workbookTags.ts): every sheet canvas tags
 * all of its reads, every workbook canvas the reads that leave the workbook —
 * which is what the canvas action "Generate subflowchart links" uses to
 * connect embedded workbook/sheet canvases with each other. Node ids are
 * deterministic and writeCanvas keeps dragged positions and user tags.
 */

export const SUFFIX_SHEET = "_sheet";
export const SUFFIX_WORKBOOK = "_workbook";

const COLOR_SHEET = "4"; // green

/** Read-group tags kept per (reader sheet, source sheet) pair; the rest collapse into one `+N more` tag. */
const MAX_TAGS_PER_PAIR = 25;

export interface WorkbookGenerateResult {
	outBase: string;
	workbookCount: number;
	sheetCount: number;
	canvasCount: number;
	edgeCount: number;
	/** Reads into workbooks this run did not generate (other folders) — only visible via "Generate subflowchart links". */
	crossWorkbookReads: number;
	indirectCells: number;
	/** Linked workbook files with no expanded package in the vault → formula cells. */
	unresolved: Record<string, number>;
	staleFiles: string[];
	prunedFiles: string[];
	/** `-edge-info.md` notes created, changed or trashed. */
	edgeInfoWritten: string[];
}

function safeName(name: string): string {
	const s = name.replace(/[\\/:*?"<>|#^[\]]/g, "-").replace(/[. ]+$/, "").trim();
	return s || "unnamed";
}

/** Output base for a run on `root`. */
export function workbookOutBase(root: TFolder): string {
	const base = isWorkbookPackage(root) ? root.parent ?? root : root;
	return normalizePath(base.path === "/" ? WORKBOOK_FLOWCHARTS_DIR : `${base.path}/${WORKBOOK_FLOWCHARTS_DIR}`);
}

function mirroredDir(model: WorkbookModel, wb: WorkbookAnalysis): string {
	const base = isWorkbookPackage(model.root) ? model.root.parent ?? model.root : model.root;
	const parent = wb.info.pkg.folder.parent?.path ?? "";
	if (base.path === "/") return parent === "/" ? "" : parent;
	if (parent === base.path) return "";
	return parent.startsWith(base.path + "/") ? parent.slice(base.path.length + 1) : "";
}

/** Sheet name → canvas stem, unique case-insensitively within the workbook. */
function sheetStems(sheets: SheetAnalysis[]): Map<string, string> {
	const out = new Map<string, string>();
	const used = new Set<string>();
	for (const s of sheets) {
		let stem = safeName(s.sheet.name);
		if (used.has(stem.toLowerCase())) stem = `${stem} ~${shortHash(s.sheet.xmlPath)}`;
		used.add(stem.toLowerCase());
		out.set(s.sheet.xmlPath, stem);
	}
	return out;
}

function link(path: string, alias: string): string {
	return `[[${path}|${alias.replace(/[|\]]/g, "-")}]]`;
}

function sheetCardText(wb: WorkbookAnalysis, s: SheetAnalysis): string {
	const lines: string[] = [`## ${s.sheet.name}${s.sheet.hidden ? " (hidden)" : ""}`];
	const wbLink = wb.info.originalFile ? link(wb.info.originalFile.path, wb.info.originalFile.name) : wb.info.pkg.name;
	lines.push(`**Workbook:** ${wbLink}`);
	lines.push(`**Sheet xml:** ${link(s.sheet.xmlPath, s.sheet.xmlPath.split("/").pop() ?? "sheet")}`);
	lines.push(`**Used range:** ${s.dimension || "?"} · **formula cells:** ${s.formulaCount}`);
	if (s.reads.length > 0) {
		lines.push("", "**Reads from:**");
		for (const r of s.reads) {
			const cells = r.groups.reduce((a, g) => a + g.cellCount, 0);
			const where = r.external ? `${r.source.workbookName} ▸ ${r.source.sheetName}` : r.source.sheetName;
			lines.push(`- ${link(r.source.xmlPath, where)} — ${cells} cell(s), ${r.groups.length} formula group(s)`);
		}
	}
	if (s.indirectCount > 0) lines.push("", `INDIRECT formula cells (not traced): ${s.indirectCount}`);
	if (s.unresolved.size > 0) {
		lines.push("", "**External workbooks not in the vault:**");
		for (const [k, n] of [...s.unresolved].sort()) lines.push(`- ${k} (${n} cell(s))`);
	}
	return lines.join("\n");
}

function readsTagsOf(s: SheetAnalysis, filter: (external: boolean) => boolean): string[] {
	const tags: string[] = [];
	for (const r of s.reads) {
		if (!filter(r.external)) continue;
		const groups = r.groups.slice(0, MAX_TAGS_PER_PAIR);
		for (const g of groups) {
			tags.push(readsTagFor({ source: r.source.xmlPath, readerSheet: s.sheet.name, cells: g.cells, formula: g.formula, count: g.cellCount }));
		}
		const rest = r.groups.slice(MAX_TAGS_PER_PAIR);
		if (rest.length > 0) {
			tags.push(
				readsTagFor({
					source: r.source.xmlPath,
					readerSheet: s.sheet.name,
					cells: `+${rest.length} more formula groups`,
					formula: "(see the workbook pointer index)",
					count: rest.reduce((a, g) => a + g.cellCount, 0),
				}),
			);
		}
	}
	return tags;
}

export async function generateWorkbookFlowcharts(plugin: CodeFilesPlugin, model: WorkbookModel): Promise<WorkbookGenerateResult> {
	const app = plugin.app;
	const outBase = workbookOutBase(model.root);
	const tree = normalizePath(`${outBase}/Subflowcharts`);
	const result: WorkbookGenerateResult = {
		outBase,
		workbookCount: model.workbooks.length,
		sheetCount: 0,
		canvasCount: 0,
		edgeCount: 0,
		crossWorkbookReads: 0,
		indirectCells: 0,
		unresolved: {},
		staleFiles: [],
		prunedFiles: [],
		edgeInfoWritten: [],
	};
	const embedSize = parseEmbedSize(plugin.settings.edgeLabelEmbedSize);
	const treeDir = app.vault.getAbstractFileByPath(tree);
	const preexisting = treeDir instanceof TFolder ? collectCanvasFiles(treeDir) : [];
	const written = new Set<string>();
	const w = plugin.settings.canvasNodeWidth;
	const h = plugin.settings.canvasNodeHeight;

	for (const wb of model.workbooks) {
		const rel = mirroredDir(model, wb);
		const dir = normalizePath(`${tree}/${rel ? rel + "/" : ""}${safeName(wb.info.pkg.name)}${SUFFIX_WORKBOOK}`);
		const stems = sheetStems(wb.sheets);
		const canvasOf = new Map<string, string>();
		for (const s of wb.sheets) canvasOf.set(s.sheet.xmlPath, `${dir}/${stems.get(s.sheet.xmlPath)}${SUFFIX_SHEET}.canvas`);

		// Sheet canvases.
		for (const s of wb.sheets) {
			result.sheetCount++;
			result.indirectCells += s.indirectCount;
			for (const [k, n] of s.unresolved) {
				const file = k.split("!")[0];
				result.unresolved[file] = (result.unresolved[file] ?? 0) + n;
			}
			const key = `xlsheet:${s.sheet.xmlPath}`;
			const spec: NodeSpec = {
				key,
				id: stableId(key),
				// Hidden sheets stay uncoloured.
				node: { id: "", type: "text", text: sheetCardText(wb, s), ...(s.sheet.hidden ? {} : { color: COLOR_SHEET }) },
				width: 520,
				height: Math.min(900, 200 + 26 * (s.reads.length + s.unresolved.size)),
			};
			const path = canvasOf.get(s.sheet.xmlPath)!;
			await writeCanvas(app, path, buildCanvasData([spec], [], plugin), {
				tags: [TAG_SHEET, sheetIdTag(s.sheet.xmlPath), ...readsTagsOf(s, () => true)],
			});
			written.add(path.toLowerCase());
			result.canvasCount++;
			await new Promise((r) => setTimeout(r, 0));
		}

		// Workbook canvas: sheet canvases + the reads between them.
		const wbPath = `${dir}/${safeName(wb.info.pkg.name)}${SUFFIX_WORKBOOK}.canvas`;
		const infoPath = edgeInfoPathFor(wbPath);
		const specs = wb.sheets.map((s) => subflowchartNodeSpec(canvasOf.get(s.sheet.xmlPath)!, w, h));
		const edges: EdgeSpec[] = [];
		const sections = new Map<string, EdgeInfoSection>();
		const externalTags: string[] = [];
		for (const s of wb.sheets) {
			for (const r of s.reads) {
				if (r.external) {
					result.crossWorkbookReads++;
					continue;
				}
				const from = canvasOf.get(r.source.xmlPath);
				if (!from) continue;
				const lines = r.groups.map((g) =>
					readLabelLine({ source: r.source.xmlPath, readerSheet: s.sheet.name, cells: g.cells, formula: g.formula, count: g.cellCount } as ReadsTag, false),
				);
				// Every read group (the label used to show the first 8), sorted and deduped like capLabel.
				const all = [...new Set(lines)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
				const id = stableId(`xr:${r.source.xmlPath}->${s.sheet.xmlPath}`);
				const heading = edgeInfoHeading(`${r.source.sheetName} → ${s.sheet.name}`, "xr", id);
				const cells = r.groups.reduce((a, g) => a + g.cellCount, 0);
				sections.set(sectionKey("xr", id), {
					heading,
					lines: [
						`**${s.sheet.name}** reads from **${r.source.sheetName}** — ${cells} cell(s), ${r.groups.length} formula group(s):`,
						"",
						...all.map((l) => `- ${codeSpan(l)}`),
					],
				});
				const summary = `${r.groups.length} formula group(s)`;
				edges.push({
					fromKey: `canvas:${from}`,
					toKey: `canvas:${canvasOf.get(s.sheet.xmlPath)}`,
					label: edgeInfoLabel(infoPath, heading, summary, embedSize),
				});
			}
			externalTags.push(...readsTagsOf(s, (external) => external));
		}
		// Written before the canvas so the label embeds resolve on first render.
		const info = await writeEdgeInfo(app, wbPath, sections, (key) => key.startsWith("xr "), plugin.settings.pruneToSystemTrash);
		if (info.changed) result.edgeInfoWritten.push(info.path);
		await writeCanvas(app, wbPath, buildCanvasData(specs, edges, plugin), {
			tags: [TAG_WORKBOOK, workbookIdTag(wb.info.pkg.path), ...externalTags],
		});
		written.add(wbPath.toLowerCase());
		result.canvasCount++;
		result.edgeCount += edges.length;
	}

	for (const f of preexisting) {
		if (written.has(f.path.toLowerCase())) continue;
		const tags = await readCanvasTags(app, f);
		const generated = tags.includes(TAG_SHEET) || tags.includes(TAG_WORKBOOK);
		if (generated && plugin.settings.pruneStaleFlowcharts) {
			await app.vault.trash(f, plugin.settings.pruneToSystemTrash);
			result.prunedFiles.push(f.path);
			const info = await trashEdgeInfo(app, f.path, plugin.settings.pruneToSystemTrash);
			if (info) result.prunedFiles.push(info);
		} else {
			result.staleFiles.push(f.path);
		}
	}
	if (result.prunedFiles.length > 0) await removeEmptyDirs(plugin, tree);
	return result;
}

/** Removes `_workbook` / mirrored folders left empty under the tree by pruning. */
async function removeEmptyDirs(plugin: CodeFilesPlugin, tree: string): Promise<void> {
	const app = plugin.app;
	const root = app.vault.getAbstractFileByPath(tree);
	if (!(root instanceof TFolder)) return;
	const dirs: TFolder[] = [];
	const walk = (d: TFolder) => {
		for (const c of d.children) if (c instanceof TFolder) walk(c);
		dirs.push(d);
	};
	walk(root);
	for (const d of dirs) {
		if (d === root) continue;
		try {
			const listing = await app.vault.adapter.list(d.path);
			if (listing.files.length === 0 && listing.folders.length === 0) await app.vault.delete(d, true);
		} catch (e) {
			console.warn(`vscode-editor: could not remove empty folder ${d.path}`, e);
		}
	}
}