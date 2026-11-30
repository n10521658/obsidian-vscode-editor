export interface ParsedLink {
	path: string;
	/** The "#heading", "#^block", or "#symbol#2" part of the original link, if any. */
	subpath?: string;
}

/** Split `path#heading`, `path#^block` and `path|alias` link text. */
export function parseLinkText(raw: string): ParsedLink | null {
	let text = raw.trim();
	if (!text) return null;

	const pipe = text.indexOf('|');
	if (pipe >= 0) text = text.slice(0, pipe);

	let cut = text.length;
	for (const marker of ['#', '^']) {
		const index = text.indexOf(marker);
		if (index >= 0 && index < cut) cut = index;
	}

	const path = decodeSafely(text.slice(0, cut).trim()).replace(/\\/g, '/');
	if (!path) return null;

	let subpath = text.slice(cut).trim();
	if (subpath.startsWith('^')) subpath = '#' + subpath;

	return { path, subpath: subpath || undefined };
}

/** True when any path segment is a dot-folder (.decompile-dumps, .github, ...). */
export function looksLikeHiddenPath(path: string): boolean {
	return path
		.replace(/\\/g, '/')
		.split('/')
		.some(
			(segment) =>
				segment.startsWith('.') && segment !== '.' && segment !== '..',
		);
}

/** Lowercase file extension without leading dot, or empty string if none. */
export function extensionOf(path: string): string {
	const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
	const name = path.slice(slash + 1);
	const dot = name.lastIndexOf('.');
	if (dot <= 0) return '';
	return name.slice(dot + 1).toLowerCase();
}

export function parentPath(path: string): string {
	const index = path.lastIndexOf('/');
	return index < 0 ? '' : path.slice(0, index);
}

/**
 * Normalise a vault-relative path without Node's `path` module (mobile-safe).
 * Returns null when the path escapes the vault root.
 */
export function normalizeVaultPath(input: string): string | null {
	const parts = input.replace(/\\/g, '/').split('/');
	const out: string[] = [];

	for (const part of parts) {
		if (!part || part === '.') continue;
		if (part === '..') {
			if (out.length === 0) return null;
			out.pop();
			continue;
		}
		out.push(part);
	}

	return out.length > 0 ? out.join('/') : null;
}

/**
 * Build the on-disk candidates for a link, most likely first.
 *
 * Links written by the user may be vault-absolute, relative, use backslashes,
 * start with "./", or omit the .md extension. Hidden notes also need relative
 * paths resolved against their own folder before the vault root.
 */
export function candidatePaths(
	linkPath: string,
	sourcePath: string,
	sourceIsHidden: boolean,
): string[] {
	const candidates: string[] = [];
	const sourceDir = sourcePath ? parentPath(sourcePath) : '';

	const push = (value: string | null) => {
		if (value && !candidates.includes(value)) candidates.push(value);
	};

	const pushWithExtension = (value: string | null) => {
		push(value);
		if (value && !hasExtension(value)) push(value + '.md');
	};

	if (linkPath.startsWith('/')) {
		pushWithExtension(normalizeVaultPath(linkPath));
		return candidates;
	}

	const isExplicitlyRelative =
		linkPath === '.' ||
		linkPath === '..' ||
		linkPath.startsWith('./') ||
		linkPath.startsWith('../');

	if (isExplicitlyRelative) {
		pushWithExtension(normalizeVaultPath(join(sourceDir, linkPath)));
	} else if (sourceIsHidden) {
		// Inside a hidden note, [client/AGENTS.md](client/AGENTS.md) means
		// ".decompile-dumps/<repo>/client/AGENTS.md", not vault-root client/.
		pushWithExtension(normalizeVaultPath(join(sourceDir, linkPath)));
		pushWithExtension(normalizeVaultPath(linkPath));
	} else {
		pushWithExtension(normalizeVaultPath(linkPath));
		pushWithExtension(normalizeVaultPath(join(sourceDir, linkPath)));
	}

	return candidates;
}

function join(dir: string, path: string): string {
	return dir ? dir + '/' + path : path;
}

function hasExtension(path: string): boolean {
	const name = path.slice(path.lastIndexOf('/') + 1);
	return name.lastIndexOf('.') > 0;
}

function decodeSafely(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}
