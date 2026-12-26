import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** Resolve the installed package, not a second list of extension factories. */
export function manifest(root: string) {
	const entries = (directory: string): string[] =>
		JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).pi.extensions;
	const packages = entries(root).map(path => resolve(root, path));
	assert.deepEqual(packages, [join(root, "mpep")]);
	const files = entries(packages[0]);
	assert.equal(files.length, 28);
	assert.equal(new Set(files).size, files.length);
	assert.ok(files.includes("./btw/index.ts"));
	return { packages, files };
}

/** The lower-level oracles install their own observer in place of BTW. Only
 * those tests use this subset. Installed integration always loads the package. */
export function peers(root: string): string[] {
	const files = manifest(root).files.filter(path => path !== "./btw/index.ts");
	assert.equal(files.length, 27);
	return files;
}
