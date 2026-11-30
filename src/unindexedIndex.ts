import { App, FileStats, Stat, TAbstractFile, TFile, TFolder } from 'obsidian';

import { parentPath } from './linkPath';

interface VaultInternals {
	fileMap: Record<string, TAbstractFile>;
}

interface UniqueFileLookup {
	add(key: string, file: TFile): void;
	remove(key: string, file: TFile): void;
}

/**
 * Makes individual files in unindexed folders (or with unindexed extensions)
 * visible to Obsidian's vault by adding TFile objects to the in-memory file
 * map and metadata cache lookup.
 *
 * This is deliberately lazy: dump folders or vaults with tens of thousands of
 * XML/code files are never scanned on startup — only files that are actually
 * linked, hovered, embedded, or opened are registered.
 */
export class UnindexedIndex {
	private readonly fileMap: Record<string, TAbstractFile>;
	private readonly uniqueFileLookup: UniqueFileLookup | null;

	private readonly files = new Map<string, TFile>();
	private readonly folders = new Map<string, TFolder>();

	constructor(private readonly app: App) {
		this.fileMap = (app.vault as unknown as VaultInternals).fileMap;
		this.uniqueFileLookup =
			(
				app.metadataCache as unknown as {
					uniqueFileLookup?: UniqueFileLookup;
				}
			).uniqueFileLookup ?? null;
	}

	has(path: string): boolean {
		return this.files.has(path);
	}

	getFiles(): TFile[] {
		return Array.from(this.files.values());
	}

	async ensureFile(path: string, stat?: Stat | null): Promise<TFile | null> {
		const existing = this.app.vault.getAbstractFileByPath(path);

		if (existing instanceof TFile) {
			if (this.files.has(path)) await this.refreshStat(existing, path);
			return existing;
		}
		if (existing) return null; // The link points at a folder.

		const info = stat ?? (await this.app.vault.adapter.stat(path));
		if (!info || info.type !== 'file') return null;

		const parent = this.ensureFolder(parentPath(path));
		if (!parent) return null;

		const name = fileName(path);
		const { basename, extension } = splitFileName(name);

		// Obsidian does not expose a TFile constructor, so build one from the
		// real prototype with the same fields the constructor would set.
		const file = construct<TFile>(TFile.prototype, {
			path,
			name,
			basename,
			extension,
			parent,
			vault: this.app.vault,
			stat: toFileStats(info),
			deleted: false,
			saving: 0,
		});

		// Keep the file out of folder.children/getAllLoadedFiles so Obsidian's
		// vault-wide enumeration still treats dot-folders and unindexed
		// extensions as unindexed.
		this.fileMap[path] = file;
		this.addToUniqueLookup(file);
		this.files.set(path, file);

		return file;
	}

	dispose(): void {
		for (const [path, file] of this.files) {
			if (this.fileMap[path] === file) delete this.fileMap[path];
			removeFromParent(file);
			this.removeFromUniqueLookup(file);
		}
		this.files.clear();

		// Reverse insertion order so children are gone before their parents.
		for (const [path, folder] of Array.from(this.folders).reverse()) {
			if (folder.children.length > 0) continue;
			if (this.fileMap[path] === folder) delete this.fileMap[path];
			removeFromParent(folder);
		}
		this.folders.clear();
	}

	private ensureFolder(path: string): TFolder | null {
		if (!path) return this.app.vault.getRoot();

		const existing = this.app.vault.getAbstractFileByPath(path);
		if (existing instanceof TFolder) return existing;
		if (existing) return null;

		const parent = this.ensureFolder(parentPath(path));
		if (!parent) return null;

		const folder = construct<TFolder>(TFolder.prototype, {
			path,
			name: fileName(path),
			parent,
			vault: this.app.vault,
			children: [],
			deleted: false,
		});

		this.fileMap[path] = folder;
		this.folders.set(path, folder);

		return folder;
	}

	private async refreshStat(file: TFile, path: string): Promise<void> {
		const info = await this.app.vault.adapter.stat(path);
		if (info?.type === 'file') file.stat = toFileStats(info);
	}

	private addToUniqueLookup(file: TFile): void {
		try {
			this.uniqueFileLookup?.add(file.name.toLowerCase(), file);
		} catch {
			// The lookup is internal; opening the file still works without it.
		}
	}

	private removeFromUniqueLookup(file: TFile): void {
		try {
			this.uniqueFileLookup?.remove(file.name.toLowerCase(), file);
		} catch {
			// Ignore an already-cleared lookup (e.g. vault reload).
		}
	}
}

function construct<T>(prototype: object, fields: object): T {
	return Object.assign(Object.create(prototype), fields) as T;
}

function removeFromParent(file: TAbstractFile): void {
	const parent = file.parent;
	if (!parent) return;
	const index = parent.children.indexOf(file);
	if (index >= 0) parent.children.splice(index, 1);
}

function fileName(path: string): string {
	return path.slice(path.lastIndexOf('/') + 1);
}

function splitFileName(name: string): { basename: string; extension: string } {
	const dot = name.lastIndexOf('.');
	if (dot <= 0) return { basename: name, extension: '' };
	return { basename: name.slice(0, dot), extension: name.slice(dot + 1) };
}

function toFileStats(stat: Stat): FileStats {
	return { ctime: stat.ctime, mtime: stat.mtime, size: stat.size };
}
