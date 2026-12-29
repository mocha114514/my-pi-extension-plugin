import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { runInstalled } = jiti("./sandbox.ts");

for (const scenario of [
	"headless", "worker", "guard-child", "http", "ws", "bundle-http", "bundle-ws",
	"bundle-local-grep", "bundle-local-reload", "bundle-local-grep-hosted",
]) {
	test(`BTW4: installed Pi, 29 factories, ${scenario}`, t => runInstalled(t, scenario));
}
