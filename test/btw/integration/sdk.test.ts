import test from "node:test";
import { runInstalled } from "./sandbox.ts";

// Exercise native Pi turn boundaries, not a particular adapter's exports.
for (const scenario of ["sdk-tools", "bundle-sdk-tools"]) {
	test(`BTW: sample only complete tool batches (${scenario})`, t => runInstalled(t, scenario));
}
