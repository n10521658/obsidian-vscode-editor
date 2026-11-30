
import { Notice, TextFileView, TFile, ViewStateResult, WorkspaceLeaf } from "obsidian";
import { viewType } from "./common";
import CodeFilesPlugin from "./main";
import * as monaco from 'monaco-editor'
import { getLanguage, getThemeColor, genEditorSettings, hasSkippedTokenizationLine } from "./ObsidianUtils";
import { parseCodeSubpath, isSymbolCapableExtension } from "./symbolResolver";
import { revealCellElement } from "./xmlCells";


export class CodeEditorView extends TextFileView {

	value = "";
	monacoEditor: monaco.editor.IStandaloneCodeEditor;
	private pendingSubpath: string | null = null;
	private cellDecorations: monaco.editor.IEditorDecorationsCollection | null = null;


	constructor(leaf: WorkspaceLeaf, private plugin: CodeFilesPlugin) {
		super(leaf);
	}

	/*
	execute order: onOpen -> onLoadFile -> setViewData -> onUnloadFile -> onClose
	*/
	async onOpen() {
		await super.onOpen();
	}

	async setState(state: any, result: ViewStateResult): Promise<void> {
		if (
			typeof state?.file === "string" &&
			!this.app.vault.getAbstractFileByPath(state.file)
		) {
			await this.plugin.unindexedLinks?.ensureFile(state.file);
		}
		await super.setState(state, result);
	}

	async onLoadFile(file: TFile) {

		let setting = genEditorSettings(this.plugin.settings, this.file?.extension ?? file.extension ?? "");
		this.monacoEditor = monaco.editor.create(this.contentEl, setting);

		this.monacoEditor.onDidChangeModelContent(() => {
			this.requestSave();
		});

		this.addCtrlKeyWheelEvents();
		this.addKeyEvents();

		// const model = this.monacoEditor.getModel();
		// monaco.editor.setModelLanguage(model, this.getLanguage());
		await super.onLoadFile(file);

		// Monaco's content hover says "Tokenization is skipped for long lines…"
		// on every hover over a line at/above its tokenization limit. A sheet xml
		// is one such line, so disable hover and report it once as a Notice.
		if (hasSkippedTokenizationLine(this.monacoEditor)) {
			this.monacoEditor.updateOptions({ hover: { enabled: false } });
			new Notice("Tokenization is skipped for long lines for performance reasons.");
		}

		// [[file.cs#SomeSymbol]] links carry a subpath in ephemeral state —
		// jump to the symbol once the file is loaded.
		const ephemeralState: any = this.leaf.getEphemeralState();
		if (ephemeralState?.subpath) {
			this.pendingSubpath = ephemeralState.subpath;
		}
		await this.revealPendingSymbol();
	}

	setEphemeralState(state: any) {
		super.setEphemeralState(state);
		if (state?.subpath) {
			this.pendingSubpath = state.subpath;
			this.revealPendingSymbol();
		}
	}

	private async revealPendingSymbol() {
		if (!this.pendingSubpath || !this.monacoEditor || !this.file) return;
		const extension = this.file.extension;
		const { symbol, occurrence } = parseCodeSubpath(this.pendingSubpath);
		if (!symbol) return;

		// [[sheet1.xml#B7]] addresses a cell, not a code symbol. Sheet xml is a
		// single line, so the jump is a scroll to the cell element.
		if (extension.toLowerCase() === "xml") {
			this.pendingSubpath = null;
			this.revealXmlCell(symbol);
			return;
		}

		if (!isSymbolCapableExtension(extension)) return;

		const symbolRange = await this.plugin.symbolResolver.findSymbol(
			this.monacoEditor.getValue(), extension, symbol, occurrence,
			this.plugin.settings.linkableSymbolKinds
		);
		if (!symbolRange) return;

		this.pendingSubpath = null;
		this.monacoEditor.revealLineInCenter(symbolRange.startLine);
		this.monacoEditor.setPosition({ lineNumber: symbolRange.startLine, column: 1 });
		this.monacoEditor.focus();
	}

	/** Scrolls to and marks a `#A1` cell; no cell of that ref = stay at the top. */
	private revealXmlCell(subpath: string) {
		this.cellDecorations?.clear();
		this.cellDecorations = null;
		const decorations = revealCellElement(this.monacoEditor, this.monacoEditor.getValue(), subpath);
		if (!decorations) return;
		this.cellDecorations = decorations;
		this.monacoEditor.focus();
	}

	async onUnloadFile(file: TFile) {
		window.removeEventListener('keydown', this.keyHandle, true);
		this.cellDecorations?.clear();
		this.cellDecorations = null;
		await super.onUnloadFile(file);
		this.monacoEditor.dispose();
	}

	async onClose() {
		await super.onClose();
	}

	onResize() {
		this.monacoEditor.layout();
	}

	getViewType(): string {
		return viewType;
	}

	getContext(file?: TFile) {
		return file?.path ?? this.file?.path;
	}



	getViewData = () => {
		return this.monacoEditor.getValue();
	}

	setViewData = (data: string, clear: boolean) => {
		if (clear) {
			this.monacoEditor.getModel()?.setValue(data);
		} else {
			this.monacoEditor.setValue(data);
		}
	}
	clear = () => {
		this.monacoEditor.setValue('');
	}

	private addKeyEvents = () => {
		window.addEventListener('keydown', this.keyHandle, true);
	}

	private addCtrlKeyWheelEvents = () => {
		this.containerEl.addEventListener('wheel', this.mousewheelHandle, true);

	}

	/*
	修复不支持 `ctrl + 按键`快捷键的问题
	原因是obsidian在app.js中增加了全局的keydown并且useCapture为true，猜测可能是为了支持快捷键就把阻止了子元素的事件的处理了
	*/
	private keyHandle = (event: KeyboardEvent) => {
		if (!this.monacoEditor.hasTextFocus())
			return;

		const ctrlMap = new Map<string, string>([
			['f', 'actions.find'],
			['h', 'editor.action.startFindReplaceAction'],
			['/', 'editor.action.commentLine'],
			['Enter', 'editor.action.insertLineAfter'],
			['[', 'editor.action.outdentLines'],
			[']', 'editor.action.indentLines'],
			['d', 'editor.action.copyLinesDownAction'],
			['v', 'paste'],
		]);
		if (event.ctrlKey) {
			const triggerName = ctrlMap.get(event.key);
			if (triggerName) {
				event.preventDefault();
				event.stopPropagation();
				if (triggerName === 'paste') {
					navigator.clipboard.readText().then((clipboard) => {
						this.monacoEditor.trigger('source', triggerName, {text: clipboard });
					})
				}
				else {
					this.monacoEditor.trigger('source', triggerName, null);
				}
			}
		}


		if (event.altKey) {
			if (event.key === 'z') {
				this.plugin.settings.wordWrap = !this.plugin.settings.wordWrap;
				this.plugin.saveSettings();
				this.monacoEditor.updateOptions({
					wordWrap: this.plugin.settings.wordWrap ? "on" : "off",
				})

			}
		}

	}

	private mousewheelHandle = (event: WheelEvent) => {
		if (event.ctrlKey) {
			let delta = 0 < event.deltaY ? 1 : -1;
			this.plugin.settings.fontSize += delta;
			this.plugin.saveSettings();
			this.monacoEditor.updateOptions({
				fontSize: this.plugin.settings.fontSize,
			})
			// Stop event propagation, so that the editor doesn't scroll
			// scroll is monaco-editor's default behavior
			event.stopPropagation();
		}
	}




}
