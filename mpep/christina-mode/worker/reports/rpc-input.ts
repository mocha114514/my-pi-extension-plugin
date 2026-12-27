import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { wrapMethod } from "../../../shared/method-wrappers.ts";

// Reviewed Pi dist and bundled CLI. Identify the actual LF reader between the
// RPC shutdown listener and its own EOF listener, never by listener index.
// These are compatibility witnesses, NOT authority to dispatch a request.
const readers = new Set([
	"45d237a7f579ad370ddba6d29d4b1ae33ebb5e087a0ed1dfc87c3c31906b7920",
	"431a921f9b37f15486e1425cdf1c72eab528ee09824ced716d579232403d36cd",
]);
const shutdown = new Set(["()=>{voidshutdown();}", "()=>{shutdown()}"]);
const eof = new Set([
	'()=>{constline=buffer+decoder.end();buffer="";if(line.length>0)emitLine(line);}',
	'()=>{letline=buffer+decoder.end();buffer="",line.length>0&&emitLine(line)}',
]);
const preflights = new Set([
	'(disposition)=>{preflightSucceeded=true;output(success(id,"prompt",{disposition}));}',
	'disposition=>{preflightSucceeded=!0,output(success(id,"prompt",{disposition}))}',
]);

function source(fn: Function): string {
	return Function.prototype.toString.call(fn).replace(/\s/g, "");
}

export function rpcPreflight(fn: Function): boolean {
	return preflights.has(source(fn));
}

function reader(fn: Function): boolean {
	return readers.has(createHash("sha256").update(source(fn)).digest("hex"));
}

type Route = (command: Record<string, unknown>, forward: (line: string) => void) => boolean;
type Listener = (...args: any[]) => void;

/** Install once on the managed input instance, before Pi attaches its reader.
 * Pi keeps the same reader across rebinds. Only the owner of that reader sees
 * the unwrapped prompt; no synthetic data event reaches another listener.
 * Node's off(event, original) also removes a wrapper with .listener=original. */
export function observeRpcInput(input: Readable) {
	let route: Route | undefined;
	let data: (Listener & { listener: Listener }) | undefined;
	let end: Listener | undefined;
	const decoder = new StringDecoder("utf8");
	let partial = "";

	function current() {
		const listeners = input.rawListeners("data");
		return !!data && !!end && listeners.includes(data) && !listeners.some(reader) &&
			input.rawListeners("end").includes(end) && input.rawListeners("end").filter(fn => shutdown.has(source(fn))).length === 1;
	}

	const restore = wrapMethod<Readable, [string | symbol, Listener], Readable>(input, "on", (next, name, fn) => {
		if (name === "data" && !data && reader(fn) && input.rawListeners("end").some(cb => shutdown.has(source(cb)))) {
			const forward = (line: string) => fn.call(input, line);
			const receive = (part: Buffer | string) => {
				const text = typeof part === "string" ? part : decoder.write(part);
				let start = 0;
				for (let lf = text.indexOf("\n"); lf !== -1; lf = text.indexOf("\n", start)) {
					const line = partial + text.slice(start, lf + 1);
					partial = "";
					start = lf + 1;
					let parsed: unknown;
					try { parsed = JSON.parse(line); } catch { /* Let Pi diagnose malformed input. */ }
					if (parsed && typeof parsed === "object" && route?.(parsed as Record<string, unknown>, forward)) continue;
					forward(line);
				}
				partial += text.slice(start);
			};
			data = Object.assign(receive, { listener: fn });
			return next(name, data);
		}
		if (name === "end" && data && eof.has(source(fn))) {
			restore();
			end = Object.assign(() => {
				const tail = partial + decoder.end();
				partial = "";
				// Preserve native EOF for ordinary unterminated commands. A
				// truncated private envelope cannot be a Pi prompt on its own.
				if (tail) data?.listener.call(input, tail);
				fn.call(input);
			}, { listener: fn });
			return next(name, end);
		}
		return next(name, fn);
	});
	return {
		current,
		bind(handler: Route) {
			route = handler;
			return () => { if (route === handler) route = undefined; };
		},
	};
}
