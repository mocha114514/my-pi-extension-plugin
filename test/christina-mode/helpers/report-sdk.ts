import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { compileFunction } from "node:vm";

// Resolve before a fixture changes cwd. Defer all SDK imports until it has isolated the host.
export const dist = resolve("node_modules/@earendil-works/pi-coding-agent/dist");
export const load = (file: string) => import(pathToFileURL(join(dist, file)).href);
const installed = JSON.parse(readFileSync(join(dist, "..", "package.json"), "utf8"));

/** Check the actual SDK against the installed package, independently of the production gate. */
export function assertReportSdk(sdk: { readonly VERSION: string }): void {
	assert.equal(sdk.VERSION, installed.version, "Report fixture loaded a different Pi SDK");
	assert.ok(sdk.VERSION === "1.11.0" || sdk.VERSION === "1.12.0", `Unreviewed report SDK: ${sdk.VERSION}`);
}

/** Use the shipped callbacks verbatim. The bundle keeps JSONL private in the RPC chunk;
 * its filename changes between releases, but the CLI and SDK must share that chunk. */
export async function jsonl(bundle: boolean) {
	if (!bundle) return load("modes/rpc/jsonl.js");
	const entry = readFileSync(join(dist, "bundle/index.js"), "utf8");
	const name = /import\{[^}]*\brunRpcMode\b[^}]*\}from"\.\/(chunks\/[^"/]+\.js)"/.exec(entry)?.[1];
	assert.ok(name);
	const cli = readFileSync(join(dist, "bundle/cli-runtime.js"), "utf8");
	assert.ok(cli.includes(`from"./${name}"`), "Pi CLI does not import the SDK's RPC chunk");
	const chunk = readFileSync(join(dist, "bundle", name), "utf8");
	const start = chunk.indexOf("function serializeJsonLine(");
	const end = chunk.indexOf("var RpcClient=class", start);
	assert.ok(start >= 0 && end > start && end - start < 2000);
	return compileFunction(
		chunk.slice(start, end) + ";return {serializeJsonLine,attachJsonlLineReader}",
		["StringDecoder3"],
	)(StringDecoder);
}
