import {
	App,
	MarkdownPostProcessorContext,
	MarkdownView,
	OpenViewState,
	PaneType,
	Stat,
	TFile,
} from 'obsidian';

import CodeFilesPlugin from './main';
import { viewType } from './common';
import { CodeFileEmbed } from './codeEmbed';
import {
	candidatePaths,
	extensionOf,
	looksLikeHiddenPath,
	parseLinkText,
} from './linkPath';
import { UnindexedIndex } from './unindexedIndex';

export interface ResolvedTarget {
	path: string;
	subpath?: string;
	stat?: Stat;
}

/**
 * Ported from `unindexed-links` and extended for on-demand code-file indexing:
 *
 * 1. Always resolves and lazily registers links into dot-folders
 *    (`.decompile-dumps`, `.github`, etc.) that Obsidian does not index.
 * 2. When `settings.onDemandIndexing` is enabled, `vscode-editor` skips
 *    `registerExtensions(...)` at startup so Obsidian does not index tens of
 *    thousands of `.xml`/code files up front. Instead, links, hovers, embeds,
 *    and restored tabs resolve and open those files in `CodeEditorView` on
 *    demand.
 */
export class UnindexedLinksManager {
	private readonly app: App;
	private readonly index: UnindexedIndex;
	private unloaded = false;
	private refreshTimer: number | null = null;

	/** Successful resolutions only; misses are retried so new files work. */
	private readonly resolvedTargets = new Map<string, { path: string }>();

	constructor(private readonly plugin: CodeFilesPlugin) {
		this.app = plugin.app;
		this.index = new UnindexedIndex(plugin.app);
	}

	onload(): void {
		this.plugin.register(() => this.dispose());

		this.patchOpenLinkText();
		this.plugin.registerMarkdownPostProcessor((el, ctx) =>
			this.handleRenderedElement(el, ctx),
		);

		this.plugin.registerEvent(
			this.app.workspace.on('file-open', () =>
				this.scheduleRenderedLinkRefresh(),
			),
		);
		this.plugin.registerEvent(
			this.app.workspace.on('active-leaf-change', () =>
				this.scheduleRenderedLinkRefresh(),
			),
		);
		this.plugin.register(() => {
			if (this.refreshTimer !== null) {
				window.clearTimeout(this.refreshTimer);
				this.refreshTimer = null;
			}
		});

		this.app.workspace.onLayoutReady(() => {
			if (this.unloaded) return;
			void this.registerHiddenLinkedTargets();
		});
	}

	dispose(): void {
		this.unloaded = true;
		if (this.refreshTimer !== null) {
			window.clearTimeout(this.refreshTimer);
			this.refreshTimer = null;
		}
		this.resolvedTargets.clear();
		this.index.dispose();
	}

	/** Returns all files lazily registered so far by this manager. */
	getIndexedFiles(): TFile[] {
		return this.index.getFiles();
	}

	/** Lazily registers a known vault-relative path on disk (e.g. restored tabs). */
	ensureFile(path: string, stat?: Stat | null): Promise<TFile | null> {
		return this.index.ensureFile(path, stat);
	}

	/** True when `ext` is listed in `settings.extensions` (case-insensitive). */
	isManagedExtension(ext: string): boolean {
		const normalized = ext.trim().replace(/^\./, '').toLowerCase();
		if (!normalized) return false;
		return this.plugin.settings.extensions.some(
			(e) => e.trim().replace(/^\./, '').toLowerCase() === normalized,
		);
	}

	/**
	 * True when a file with `ext` should be opened directly in `CodeEditorView`
	 * via `leaf.setViewState` because on-demand mode did not register `ext`
	 * with Obsidian's `viewRegistry`.
	 */
	shouldOpenInCodeEditor(ext: string): boolean {
		if (!this.plugin.settings.onDemandIndexing) return false;
		if (!this.isManagedExtension(ext)) return false;
		const registeredType = (
			this.app as unknown as {
				viewRegistry?: { getTypeByExtension?: (e: string) => string | null };
			}
		).viewRegistry?.getTypeByExtension?.(ext.toLowerCase());
		return !registeredType || registeredType === viewType;
	}

	/** True when raw link text points at an extension managed by this plugin. */
	looksLikeManagedLink(raw: string): boolean {
		const parsed = parseLinkText(raw);
		if (!parsed) return false;
		const ext = extensionOf(parsed.path);
		return ext !== '' && this.isManagedExtension(ext);
	}

	/**
	 * Resolves a link on disk and lazily registers its `TFile` in Obsidian's
	 * in-memory `fileMap`. Used by hover previews, symbol suggest, and link
	 * clicks.
	 */
	async resolveAndEnsureFile(
		linktext: string,
		sourcePath: string,
	): Promise<{ file: TFile; subpath?: string } | null> {
		const target = await this.resolveUnindexedLink(linktext, sourcePath);
		if (!target) return null;
		const file = await this.index.ensureFile(target.path, target.stat);
		if (!file) return null;
		return { file, subpath: target.subpath };
	}

	private patchOpenLinkText(): void {
		const workspace = this.app.workspace;
		const original = workspace.openLinkText.bind(workspace);

		const wrapped = (
			linktext: string,
			sourcePath: string,
			newLeaf?: PaneType | boolean,
			openViewState?: OpenViewState,
		): Promise<void> => {
			if (this.unloaded) {
				return original(linktext, sourcePath, newLeaf, openViewState);
			}

			const openUnindexed = async (): Promise<boolean> => {
				const target = await this.resolveUnindexedLink(
					linktext,
					sourcePath,
				);
				if (!target) return false;
				return await this.openTarget(target, newLeaf, openViewState);
			};

			// Inside an unindexed note, prefer the note's own folder before
			// Obsidian's vault-wide lookup (which may pick a same-named
			// visible file).
			if (this.isHiddenSource(sourcePath)) {
				return openUnindexed().then((opened) => {
					if (opened) return;
					return original(linktext, sourcePath, newLeaf, openViewState);
				});
			}

			const parsed = parseLinkText(linktext);
			const existing = parsed
				? this.app.metadataCache.getFirstLinkpathDest(
						parsed.path,
						sourcePath,
					)
				: null;

			if (existing) {
				if (this.shouldOpenInCodeEditor(existing.extension)) {
					return this.openFileInCodeEditor(
						existing,
						parsed?.subpath,
						newLeaf,
						openViewState,
					);
				}
				return original(linktext, sourcePath, newLeaf, openViewState);
			}

			return openUnindexed().then((opened) => {
				if (opened) return;
				return original(linktext, sourcePath, newLeaf, openViewState);
			});
		};

		workspace.openLinkText = wrapped;
		this.plugin.register(() => {
			if (workspace.openLinkText === wrapped) {
				workspace.openLinkText = original;
			}
		});
	}

	/**
	 * Links to dot-folders never enter the metadata cache, so find the files
	 * they point at once the vault is ready and register them. Managed code
	 * extensions in on-demand mode are intentionally NOT pre-scanned here.
	 */
	private async registerHiddenLinkedTargets(): Promise<void> {
		let registeredAny = false;
		const unresolved = this.app.metadataCache.unresolvedLinks;

		for (const [sourcePath, links] of Object.entries(unresolved)) {
			for (const raw of Object.keys(links)) {
				if (!looksLikeHiddenPath(raw)) continue;

				const target = await this.resolveUnindexedLink(raw, sourcePath);
				if (!target) continue;

				const file = await this.index.ensureFile(
					target.path,
					target.stat,
				);
				if (file) registeredAny = true;
			}
		}

		if (registeredAny) this.scheduleRenderedLinkRefresh();
	}

	private async handleRenderedElement(
		el: HTMLElement,
		ctx: MarkdownPostProcessorContext,
	): Promise<void> {
		await this.resolveRenderedLinks(el, ctx.sourcePath);
		await this.resolveRenderedEmbeds(el, ctx);
	}

	private async resolveRenderedLinks(
		el: ParentNode,
		sourcePath: string,
	): Promise<void> {
		const anchors = el.querySelectorAll<HTMLAnchorElement>(
			'a.internal-link.is-unresolved',
		);
		if (anchors.length === 0) return;

		const sourceIsHidden = this.isHiddenSource(sourcePath);
		const onDemand = this.plugin.settings.onDemandIndexing;

		for (const anchor of Array.from(anchors)) {
			const raw = anchor.getAttribute('data-href');
			if (!raw) continue;
			if (
				!sourceIsHidden &&
				!looksLikeHiddenPath(raw) &&
				!(onDemand && this.looksLikeManagedLink(raw))
			) {
				continue;
			}

			const target = await this.resolveUnindexedLink(raw, sourcePath);
			if (!target) continue;

			const file = await this.index.ensureFile(target.path, target.stat);
			if (!file) continue;

			const fullHref = target.subpath
				? target.path + target.subpath
				: target.path;
			anchor.classList.remove('is-unresolved');
			anchor.setAttribute('data-href', fullHref);
			anchor.setAttribute('href', fullHref);
		}
	}

	/**
	 * When on-demand indexing is on, `![[file.xml#B7]]` or `![[file.cs#Fn]]`
	 * initially renders as an unresolved embed because Obsidian's metadata
	 * cache didn't know about the file yet. Resolve it on disk, lazily register
	 * it, and mount `CodeFileEmbed` in place.
	 */
	private async resolveRenderedEmbeds(
		el: ParentNode,
		ctx: MarkdownPostProcessorContext,
	): Promise<void> {
		if (!this.plugin.settings.onDemandIndexing) return;

		const embeds = el.querySelectorAll<HTMLElement>('.internal-embed');
		if (embeds.length === 0) return;

		const sourceIsHidden = this.isHiddenSource(ctx.sourcePath);

		for (const embedEl of Array.from(embeds)) {
			if (
				embedEl.classList.contains('vscode-editor-code-embed') ||
				embedEl.classList.contains('is-loaded')
			) {
				continue;
			}

			const src = embedEl.getAttribute('src');
			if (!src) continue;
			if (
				!sourceIsHidden &&
				!looksLikeHiddenPath(src) &&
				!this.looksLikeManagedLink(src)
			) {
				continue;
			}

			const target = await this.resolveUnindexedLink(src, ctx.sourcePath);
			if (!target) continue;

			const file = await this.index.ensureFile(target.path, target.stat);
			if (!file || !this.isManagedExtension(file.extension)) continue;

			embedEl.empty();
			embedEl.classList.add('is-loaded');
			const embed = new CodeFileEmbed(
				this.plugin,
				{
					containerEl: embedEl,
					linktext: src,
					sourcePath: ctx.sourcePath,
				},
				file,
				target.subpath ?? '',
			);
			ctx.addChild(embed);
			void embed.loadFile();
		}
	}

	async resolveUnindexedLink(
		linktext: string,
		sourcePath: string,
	): Promise<ResolvedTarget | null> {
		const parsed = parseLinkText(linktext);
		if (!parsed) return null;

		const cacheKey = sourcePath + '\0' + parsed.path;
		const cached = this.resolvedTargets.get(cacheKey);
		if (cached) {
			return { path: cached.path, subpath: parsed.subpath };
		}

		const candidates = candidatePaths(
			parsed.path,
			sourcePath,
			this.isHiddenSource(sourcePath),
		);

		for (const candidate of candidates) {
			try {
				const stat = await this.app.vault.adapter.stat(candidate);
				if (stat?.type !== 'file') continue;

				this.resolvedTargets.set(cacheKey, { path: candidate });
				return { path: candidate, subpath: parsed.subpath, stat };
			} catch {
				// Unreadable path (permissions, race, malformed name).
			}
		}

		return null;
	}

	/**
	 * Opens `file` in `CodeEditorView` when on-demand mode owns its extension,
	 * or via Obsidian's standard `leaf.openFile` otherwise.
	 */
	async openFile(
		file: TFile,
		subpath?: string,
		newLeaf?: PaneType | boolean,
		openViewState?: OpenViewState,
	): Promise<void> {
		if (this.shouldOpenInCodeEditor(file.extension)) {
			await this.openFileInCodeEditor(
				file,
				subpath,
				newLeaf,
				openViewState,
			);
			return;
		}

		const leaf = this.app.workspace.getLeaf(newLeaf ?? false);
		const state: OpenViewState = { ...(openViewState ?? {}), active: true };
		if (subpath) {
			state.eState = {
				...(state.eState ?? {}),
				subpath,
			};
		}
		await leaf.openFile(file, state);
	}

	private async openTarget(
		target: ResolvedTarget,
		newLeaf: PaneType | boolean | undefined,
		openViewState: OpenViewState | undefined,
	): Promise<boolean> {
		const file = await this.index.ensureFile(target.path, target.stat);
		if (!file) return false;

		await this.openFile(file, target.subpath, newLeaf, openViewState);
		return true;
	}

	private async openFileInCodeEditor(
		file: TFile,
		subpath: string | undefined,
		newLeaf: PaneType | boolean | undefined,
		openViewState: OpenViewState | undefined,
	): Promise<void> {
		const leaf = this.app.workspace.getLeaf(newLeaf ?? false);
		const eState: Record<string, unknown> = {
			...(openViewState?.eState ?? {}),
		};
		if (subpath) {
			eState.subpath = subpath;
		}

		await leaf.setViewState(
			{
				type: viewType,
				state: { ...(openViewState?.state ?? {}), file: file.path },
				active: openViewState?.active ?? true,
				group: openViewState?.group,
			},
			eState,
		);
	}

	private isHiddenSource(sourcePath: string): boolean {
		return (
			looksLikeHiddenPath(sourcePath) ||
			(this.index.has(sourcePath) && looksLikeHiddenPath(sourcePath))
		);
	}

	/**
	 * Link classes are applied after Markdown post-processors run, so a short
	 * pass over open previews (and canvas cards) is needed to repair
	 * backslash/./ variants, links inside unindexed notes, and on-demand links.
	 */
	private scheduleRenderedLinkRefresh(): void {
		if (this.unloaded) return;
		if (this.refreshTimer !== null) {
			window.clearTimeout(this.refreshTimer);
		}
		this.refreshTimer = window.setTimeout(() => {
			this.refreshTimer = null;
			void this.refreshRenderedLinks();
		}, 250);
	}

	private async refreshRenderedLinks(): Promise<void> {
		for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
			if ((leaf as unknown as { isDeferred?: boolean }).isDeferred) continue;
			const view = leaf.view;
			if (!(view instanceof MarkdownView)) continue;
			if (view.getMode() !== 'preview') continue;

			await this.resolveRenderedLinks(
				view.previewMode.containerEl,
				view.file?.path ?? '',
			);
		}

		for (const leaf of this.app.workspace.getLeavesOfType('canvas')) {
			if ((leaf as unknown as { isDeferred?: boolean }).isDeferred) continue;
			const view = leaf.view as unknown as {
				file?: TFile | null;
				canvas?: { nodes?: Map<string, { contentEl?: HTMLElement }> };
			};
			const nodes = view?.canvas?.nodes;
			if (!nodes) continue;
			const sourcePath = view.file?.path ?? '';
			for (const node of nodes.values()) {
				if (node.contentEl) {
					await this.resolveRenderedLinks(node.contentEl, sourcePath);
				}
			}
		}
	}
}
