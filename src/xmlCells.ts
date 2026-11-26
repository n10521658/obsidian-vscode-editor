import * as monaco from "monaco-editor";

/**
 * Wikilinks to worksheet xml files can address cells: one cell
 * (`[[sheet1.xml#B7]]`), a rectangle (`[[sheet1.xml#A1:B3]]`) or several of
 * either (`[[sheet1.xml#A1:A3,B1:B2,C4]]`). A sheet xml is one long line of
 * OOXML (`<c r="A1" s="1" t="s"><v>3</v></c>`) and has no headings, so
 * "jumping to a cell" means scrolling to that element and selecting it.
 *
 * Only real cell elements count — `<dimension ref="A1:R38">`, `<mergeCell
 * ref="A1:B2">` and `<selection activeCell="A1">` carry the same address but
 * link nowhere. Refs are unique per worksheet, so the first `<c r="…">` is the
 * cell.
 */

/** Column letters (up to three) and a 1-based row number. */
const CELL_REFERENCE = /^([A-Za-z]{1,3})([1-9][0-9]{0,6})$/;

/**
 * Upper bound on how many cells one link may expand to. A worksheet holds 17
 * billion cells, so `#A1:XFD1048576` would otherwise iterate for hours and
 * create a decoration per cell; anything past the limit is ignored.
 */
const MAX_CELLS = 10000;

/** One `indexOf` per address is cheaper than a full scan up to this size. */
const SCAN_THRESHOLD = 8;

/** Decoration class (styles.css) that keeps the cells marked after the selection is lost. */
export const XML_CELL_HIGHLIGHT_CLASS = "vscode-editor-xml-cell-highlight";

/** Decoration class (styles.css) that bolds the cached value of a highlighted cell. */
export const XML_CELL_VALUE_HIGHLIGHT_CLASS = "vscode-editor-xml-cell-value-highlight";

export interface TextRange {
	start: number;
	end: number; // exclusive
}

/**
 * Normalizes a link subpath (`#b7`, `B7`) into a single cell address (`B7`),
 * or null when it is not one. Forgiving on case (OOXML stores it upper-cased)
 * because a lowercase ref is still unambiguous.
 */
export function parseCellReference(subpath: string | null | undefined): string | null {
	if (!subpath) return null;
	const ref = subpath.replace(/^#/, "").trim().toUpperCase();
	return CELL_REFERENCE.test(ref) ? ref : null;
}

/**
 * Expands a link subpath into the addresses of the cells it names:
 * `a1:b2` → A1 B1 A2 B2 (row-major, like the sheet xml), `a1,b2` → A1 B2 and
 * `a1:a3,b1:b2` → A1 B1 A2 B2 A3 (each group in document order, duplicates
 * dropped). Terms that are not cell addresses are skipped, so one typo does
 * not defeat the rest of the list; null when nothing in the subpath is one.
 */
export function parseCellReferences(subpath: string | null | undefined): string[] | null {
	if (!subpath) return null;
	const text = subpath.replace(/^#/, "").trim();
	if (!text) return null;

	const refs: string[] = [];
	const seen = new Set<string>();
	let matched = false;

	const add = (ref: string) => {
		if (refs.length >= MAX_CELLS || seen.has(ref)) return;
		seen.add(ref);
		refs.push(ref);
	};

	for (const rawTerm of text.split(",")) {
		const term = rawTerm.trim();
		const bounds = term.split(":");
		if (bounds.length === 1) {
			const ref = parseCellReference(bounds[0]);
			if (!ref) continue;
			matched = true;
			add(ref);
			continue;
		}
		if (bounds.length !== 2) continue;
		const start = parseCellReference(bounds[0]);
		const end = parseCellReference(bounds[1]);
		if (!start || !end) continue;
		matched = true;

		const from = splitCellReference(start);
		const to = splitCellReference(end);
		// Forgiving on a reversed range (`b2:a1`) — normalize to the rectangle
		// the two corners describe.
		const rowFrom = Math.min(from.row, to.row);
		const rowTo = Math.max(from.row, to.row);
		const colFrom = Math.min(from.column, to.column);
		const colTo = Math.max(from.column, to.column);
		for (let row = rowFrom; row <= rowTo; row++) {
			for (let column = colFrom; column <= colTo; column++) {
				if (refs.length >= MAX_CELLS) break;
				add(`${columnName(column)}${row}`);
			}
			if (refs.length >= MAX_CELLS) break;
		}
	}

	return matched ? refs : null;
}

function splitCellReference(ref: string): { column: number; row: number } {
	const match = CELL_REFERENCE.exec(ref)!;
	let column = 0;
	for (const letter of match[1].toUpperCase()) {
		column = column * 26 + letter.charCodeAt(0) - 64;
	}
	return { column, row: parseInt(match[2], 10) };
}

function columnName(column: number): string {
	let name = "";
	for (let n = column; n > 0; n = Math.floor((n - 1) / 26)) {
		name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
	}
	return name;
}

/**
 * Offsets of the `<c r="ref">…</c>` element, end exclusive. A cell that holds
 * a cached value spans to its `</c>`; an empty one is just `<c r="ref"/>`.
 */
export function findCellElement(content: string, ref: string): TextRange | null {
	const start = findCellStart(content, ref);
	if (start < 0) return null;
	const tagEnd = content.indexOf(">", start);
	if (tagEnd < 0) return null;
	if (content[tagEnd - 1] === "/") return { start, end: tagEnd + 1 };
	const close = content.indexOf("</c>", tagEnd + 1);
	return { start, end: close < 0 ? tagEnd + 1 : close + 4 };
}

/**
 * Offset of the opening `<c … r="ref" …>` tag. Scanning for the `r` attribute
 * (with its closing quote, so A1 never matches A10) keeps this cheap on a
 * 56 MB sheet; the surrounding-tag checks then reject the address where it
 * appears outside a cell.
 */
function findCellStart(content: string, ref: string): number {
	const needle = `r="${ref}"`;
	for (let at = content.indexOf(needle); at >= 0; at = content.indexOf(needle, at + 1)) {
		// An attribute must be preceded by whitespace — this rejects `foo:r="A1"`.
		if (!/\s/.test(content[at - 1] ?? "")) continue;
		const tagStart = content.lastIndexOf("<", at);
		if (tagStart < 0) continue;
		// The tag has to be `<c` itself, not `<cols>` / `<cfRule>`.
		if (!/^<c[\s/>]/.test(content.slice(tagStart, tagStart + 3))) continue;
		// The attribute has to belong to this tag, not a later one.
		if (content.slice(tagStart, at).includes(">")) continue;
		return tagStart;
	}
	return -1;
}

/** All requested cells present in `content`, ordered by offset. */
function findCellElements(content: string, refs: string[]): TextRange[] {
	if (refs.length <= SCAN_THRESHOLD) {
		const found: TextRange[] = [];
		for (const ref of refs) {
			const cell = findCellElement(content, ref);
			if (cell) found.push(cell);
		}
		return found.sort((a, b) => a.start - b.start);
	}
	return scanCellElements(content, new Set(refs));
}

/**
 * One pass over every `<c …>` tag, collecting the elements whose `r` attribute
 * is one of `refs`. A large range costs one walk of the sheet instead of one
 * per address.
 */
function scanCellElements(content: string, refs: Set<string>): TextRange[] {
	const found: TextRange[] = [];
	const remaining = new Set(refs);
	for (let at = content.indexOf("<c "); at >= 0; at = content.indexOf("<c ", at + 1)) {
		const tagEnd = content.indexOf(">", at);
		if (tagEnd < 0) break;
		const attrAt = content.indexOf(' r="', at);
		if (attrAt < 0 || attrAt > tagEnd) continue;
		const valueStart = attrAt + 4;
		const valueEnd = content.indexOf('"', valueStart);
		if (valueEnd < 0 || valueEnd > tagEnd) continue;
		const ref = content.slice(valueStart, valueEnd);
		if (!remaining.delete(ref)) continue;

		let end = tagEnd + 1;
		if (content[tagEnd - 1] !== "/") {
			const close = content.indexOf("</c>", tagEnd + 1);
			if (close >= 0) end = close + 4;
		}
		found.push({ start: at, end });
		if (remaining.size === 0) break;
	}
	return found;
}

/**
 * Offsets of a cell's cached value text — what sits between its `<v>` and
 * `</v>`, tags excluded. Null for an empty cell (`<c r="A1"/>` or `<v></v>`)
 * and for an inline-string cell, which has no `<v>`.
 */
function findCellValueRange(content: string, cell: TextRange): TextRange | null {
	const open = content.indexOf("<v>", cell.start);
	if (open < 0 || open >= cell.end) return null;
	const start = open + 3;
	const close = content.indexOf("</v>", start);
	if (close < 0 || close + 4 > cell.end) return null;
	return close > start ? { start, end: close } : null;
}

/**
 * Selects the addressed cells, marks each cell element with a decoration and
 * marks each cached value (red bold, see styles.css) with another. A bare
 * selection is lost as soon as the editor loses focus, so the decorations keep
 * the cells visible. Returns the decoration collection so the caller can clear
 * it when another subpath arrives; null when the file has none of the cells
 * (the link still opened the file, there is just nothing to jump to).
 */
export function revealCellElement(
	editor: monaco.editor.IStandaloneCodeEditor,
	content: string,
	subpath: string
): monaco.editor.IEditorDecorationsCollection | null {
	const refs = parseCellReferences(subpath);
	const model = editor.getModel();
	if (!refs || !model) return null;
	const cells = findCellElements(content, refs);
	if (cells.length === 0) return null;

	// Monaco renders only a line's first 10 000 characters by default. A sheet
	// xml is one line, so without widening the render window the editor would
	// scroll to a blank area — extend it just past the last cell.
	const regionEnd = cells[cells.length - 1].end;
	const stopAfter = editor.getOption(monaco.editor.EditorOption.stopRenderingLineAfter);
	if (stopAfter !== -1 && stopAfter < regionEnd) {
		editor.updateOptions({ stopRenderingLineAfter: regionEnd + 4096 });
	}

	// Select the whole spanned region (scrolling to the first cell), and let the
	// decorations mark the individual cells inside it.
	const first = model.getPositionAt(cells[0].start);
	const last = model.getPositionAt(regionEnd);
	const range = new monaco.Range(first.lineNumber, first.column, last.lineNumber, last.column);
	editor.setSelection(range);
	editor.revealRangeInCenter(range, monaco.editor.ScrollType.Immediate);

	const decorations: monaco.editor.IModelDeltaDecoration[] = [];
	for (const cell of cells) {
		const cellStart = model.getPositionAt(cell.start);
		const cellEnd = model.getPositionAt(cell.end);
		decorations.push({
			range: new monaco.Range(cellStart.lineNumber, cellStart.column, cellEnd.lineNumber, cellEnd.column),
			options: { inlineClassName: XML_CELL_HIGHLIGHT_CLASS },
		});

		const value = findCellValueRange(content, cell);
		if (!value) continue;
		const valueStart = model.getPositionAt(value.start);
		const valueEnd = model.getPositionAt(value.end);
		decorations.push({
			range: new monaco.Range(valueStart.lineNumber, valueStart.column, valueEnd.lineNumber, valueEnd.column),
			options: { inlineClassName: XML_CELL_VALUE_HIGHLIGHT_CLASS },
		});
	}
	return editor.createDecorationsCollection(decorations);
}
