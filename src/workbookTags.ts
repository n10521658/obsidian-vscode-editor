/**
 * Tag vocabulary of the generated workbook sub-flowcharts (workbookFlowcharts.ts)
 * and the canvas "Generate subflowchart links" action (canvasWorkbookLinks.ts).
 *
 * Every generated canvas carries, in `metadata.frontmatter.tags`:
 *
 * - one granularity tag: `sheet` or `workbook`;
 * - one identity tag naming what it covers:
 *   `xlsheet-_colon_-<sheet xml path>` (a sheet canvas) or
 *   `xlworkbook-_colon_-<workbook package folder>` (a workbook canvas — it
 *   covers every sheet whose xml lies under that folder);
 * - one `reads` tag per group of formula cells that read another sheet:
 *   `reads-_colon_-<source sheet xml>-_field_-<reader sheet name>-_field_-<cells>-_field_-<formula>-_field_-<cell count>`.
 *   "A canvas carries `reads … S`" means "this canvas's sheet reads from S",
 *   so the drawn edge goes S → this canvas. A sheet canvas lists its own
 *   reads; a workbook canvas lists the reads of its sheets that leave the
 *   workbook (reads between its own sheets are its internal edges).
 *
 * Field values are escaped so a tag only ever contains `[A-Za-z0-9_/-]`
 * (what Obsidian accepts in a tag): `:`, `.`, `#` and space get the readable
 * escapes the code flowcharts use, anything else becomes `-_u<hex>_-`.
 *
 * This module imports nothing so flowchartCanvas.ts can import it (its
 * `isManagedTag` must recognise these tags) without an import cycle.
 */

export const TAG_SHEET = "sheet";
export const TAG_WORKBOOK = "workbook";
export const SHEET_ID_PREFIX = "xlsheet-_colon_-";
export const WORKBOOK_ID_PREFIX = "xlworkbook-_colon_-";
export const READS_PREFIX = "reads-_colon_-";
const FIELD_SEP = "-_field_-";

const NAMED: Record<string, string> = { ":": "colon", ".": "dot", "#": "hashtag", " ": "space" };
const NAMED_BACK: Record<string, string> = { colon: ":", dot: ".", hashtag: "#", space: " " };

export function escapeWbTag(s: string): string {
	let out = "";
	for (const ch of s) {
		if (/[A-Za-z0-9_/-]/.test(ch)) out += ch;
		else if (NAMED[ch]) out += `-_${NAMED[ch]}_-`;
		else out += `-_u${ch.codePointAt(0)!.toString(16)}_-`;
	}
	return out;
}

export function unescapeWbTag(s: string): string {
	return s.replace(/-_(colon|dot|hashtag|space|u[0-9a-f]+)_-/g, (_all, name: string) =>
		name[0] === "u" && name !== "u" ? String.fromCodePoint(parseInt(name.slice(1), 16)) : NAMED_BACK[name] ?? _all,
	);
}

/** True for every tag this module manages (refreshed on regeneration, never kept as a user tag). */
export function isWorkbookManagedTag(tag: string): boolean {
	return (
		tag === TAG_SHEET ||
		tag === TAG_WORKBOOK ||
		tag.startsWith(SHEET_ID_PREFIX) ||
		tag.startsWith(WORKBOOK_ID_PREFIX) ||
		tag.startsWith(READS_PREFIX)
	);
}

export function sheetIdTag(xmlPath: string): string {
	return SHEET_ID_PREFIX + escapeWbTag(xmlPath);
}

export function workbookIdTag(packagePath: string): string {
	return WORKBOOK_ID_PREFIX + escapeWbTag(packagePath);
}

export interface ReadsTag {
	/** Vault path of the sheet xml that is read from. */
	source: string;
	/** Name of the sheet holding the reading cells. */
	readerSheet: string;
	/** Compressed cell ranges (`D18:D40, F18:F40`). */
	cells: string;
	/** Display formula of the first cell of the group (`=Production!E32`). */
	formula: string;
	/** Number of formula cells in the group. */
	count: number;
}

export function readsTagFor(r: ReadsTag): string {
	return (
		READS_PREFIX +
		[r.source, r.readerSheet, r.cells, r.formula, String(r.count)].map(escapeWbTag).join(FIELD_SEP)
	);
}

export function parseReadsTag(tag: string): ReadsTag | null {
	if (!tag.startsWith(READS_PREFIX)) return null;
	const parts = tag.slice(READS_PREFIX.length).split(FIELD_SEP).map(unescapeWbTag);
	if (parts.length < 4) return null;
	return {
		source: parts[0],
		readerSheet: parts[1],
		cells: parts[2],
		formula: parts[3],
		count: Number(parts[4]) || 1,
	};
}

/** The identity a generated workbook canvas covers, from its tags (null for any other canvas). */
export function workbookIdentityOf(tags: string[]): { kind: "sheet" | "workbook"; path: string } | null {
	for (const t of tags) {
		if (t.startsWith(SHEET_ID_PREFIX)) return { kind: "sheet", path: unescapeWbTag(t.slice(SHEET_ID_PREFIX.length)) };
		if (t.startsWith(WORKBOOK_ID_PREFIX)) {
			return { kind: "workbook", path: unescapeWbTag(t.slice(WORKBOOK_ID_PREFIX.length)) };
		}
	}
	return null;
}

/** Whether a canvas with `identity` covers the sheet xml at `xmlPath`. */
export function coversSheet(identity: { kind: "sheet" | "workbook"; path: string }, xmlPath: string): boolean {
	if (identity.kind === "sheet") return identity.path === xmlPath;
	return xmlPath.startsWith(identity.path + "/");
}

/** One edge-label line for a read group; the reader sheet is named when the reading node is a workbook. */
export function readLabelLine(r: ReadsTag, readerIsWorkbook: boolean): string {
	const where = readerIsWorkbook ? `${quoteSheet(r.readerSheet)}!${r.cells}` : r.cells;
	return `${where}: ${r.formula}`;
}

/** Excel-style sheet prefix: quoted when the name is not a plain identifier. */
export function quoteSheet(name: string): string {
	return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(name) ? name : `'${name.replace(/'/g, "''")}'`;
}

/** Edge label from many lines: sorted, deduped, capped (`… +N more`). */
export function capLabel(lines: string[], max = 8): string {
	const uniq = [...new Set(lines)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
	if (uniq.length <= max) return uniq.join("\n");
	return [...uniq.slice(0, max), `… +${uniq.length - max} more`].join("\n");
}
