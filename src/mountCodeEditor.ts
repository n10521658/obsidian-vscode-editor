
import CodeFilesPlugin from "./main";
import * as monaco from 'monaco-editor'
import { genEditorSettings, hasSkippedTokenizationLine } from "./ObsidianUtils";


export class mountCodeEditor {
	contentEl: HTMLElement;
	value = "";
	monacoEditor: monaco.editor.IStandaloneCodeEditor;
	plugin: CodeFilesPlugin;

	constructor(contentEl: HTMLElement, plugin: CodeFilesPlugin, code: string, language: string, miniMap: boolean = true, wordWrap: boolean = false, overrides: monaco.editor.IStandaloneEditorConstructionOptions = {}) {
		this.contentEl = contentEl;
		this.plugin = plugin;
		this.value = code;

		let setting = genEditorSettings(this.plugin.settings, language, miniMap, wordWrap, overrides);
		this.monacoEditor = monaco.editor.create(this.contentEl, setting);
		this.monacoEditor.setValue(this.value);
		// Embeds and the hover preview of a sheet xml would otherwise repeat
		// Monaco's "Tokenization is skipped for long lines…" hover message; only
		// the full editor reports it, once, as an Obsidian Notice.
		if (hasSkippedTokenizationLine(this.monacoEditor)) {
			this.monacoEditor.updateOptions({ hover: { enabled: false } });
		}
	}

	getValue() {
		return this.monacoEditor.getValue();
	}


}
