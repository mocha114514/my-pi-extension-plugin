const { accessSync, constants, statSync } = require('node:fs');
const { delimiter, isAbsolute, resolve } = require('node:path');

function resolveShell(file, options) {
	if (isAbsolute(file)) return file;
	const cwd = options.cwd ?? process.cwd();
	if (file.includes('/')) return resolve(cwd, file);
	// Node searches the default POSIX PATH when an explicit env omits PATH.
	// An empty PATH is different: it searches the supplied cwd only.
	const searchPath = (options.env == null ? process.env.PATH : options.env.PATH) ?? '/usr/bin:/bin';
	for (const dir of searchPath.split(delimiter)) {
		const candidate = resolve(cwd, dir, file);
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) return candidate;
		} catch { /* Continue searching the effective shell PATH. */ }
	}
	throw new Error(`Cannot resolve supervised shell: ${file}`);
}

module.exports = { resolveShell };
