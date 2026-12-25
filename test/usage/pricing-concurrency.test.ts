import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import io from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, type TestContext } from "node:test";

const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "mpep-price-")));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = root;
after(() => {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	fs.rmSync(root, { recursive: true, force: true });
});

const initial = JSON.stringify({
	providers: {
		p: {
			models: [
				{ id: "a", cost: { input: 1 } },
				{ id: "b", cost: { input: 2 } },
			],
		},
	},
});
const list = fs.readdirSync;
const read = (path: string) => fs.readFileSync(path, "utf8");
const markers = (dir: string) => list(dir).filter(name => name.startsWith(".mpep-price-"));

async function fixture(t: TestContext) {
	const dir = fs.mkdtempSync(join(root, "case-"));
	const probes: number[] = [];
	const errors = new Map<number, string>();
	// Never consult a real process, even for an unexpected marker.
	t.mock.method(process, "kill", (pid: number, signal: number) => {
		assert.equal(signal, 0);
		probes.push(pid);
		const code = errors.get(pid);
		if (code) throw Object.assign(new Error(code), { code });
		return true;
	});
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	const { t: translate } = await import("../../mpep/shared/i18n/index.ts");
	return { dir, probes, errors, translate };
}

// Separate registry and draft per editor. A retry never silently reloads its draft.
async function editor(file: string, model: string) {
	const { loadPrices, savePrices } = await import("../../mpep/usage/pricing/prices.ts");
	const target = { provider: "p", model, chatApi: "openai-completions" };
	const registry = {
		getError: () => undefined,
		find: () => ({ provider: "p", id: model, api: target.chatApi, type: "chat" }),
	} as unknown as Parameters<typeof loadPrices>[2];
	const { prices, revision } = await loadPrices(file, target, registry);
	return {
		input: prices.input,
		save: (input: number) => savePrices(file, target, { ...prices, input }, registry, revision),
	};
}

for (const [scenario, secondModel, firstSave] of [
	["different models", "b", false],
	["the same model", "a", false],
	["first creation", "b", true],
] as const) {
	test(`price claim protects the last check through replacement: ${scenario}`, async t => {
		const { dir, translate } = await fixture(t);
		const real = join(dir, "real");
		const alias = join(dir, "alias");
		fs.mkdirSync(real);
		fs.symlinkSync(real, alias, "junction");
		const file = join(real, "config", "models.json");
		const directory = dirname(file);
		const backup = `${file}.usage-backup`;
		if (!firstSave) {
			fs.mkdirSync(directory);
			fs.writeFileSync(file, initial);
		}
		const a = await editor(file, "a");
		const b = await editor(join(alias, "config", "models.json"), secondModel);

		// A has passed its final read. Do not let its rename finish until B has
		// actually competed, rather than depending on timer or disk speeds.
		const ready = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		let owner: string | undefined;
		let competed = false;
		const rename = io.rename;
		t.mock.method(io, "rename", async (from: fs.PathLike, to: fs.PathLike) => {
			if (!owner && to === (firstSave ? file : backup)) {
				const names = markers(directory);
				assert.equal(names.length, 1);
				owner = names[0];
				assert.equal(read(join(directory, owner)), "");
				ready.resolve();
				await resume.promise;
			}
			assert.deepEqual(markers(directory), [owner]);
			await rename(from, to);
		});
		t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
			const entries = list(...args);
			if (args[0] === directory && markers(directory).length === 2) {
				competed = true;
				resume.resolve();
			}
			return entries;
		});
		syncBuiltinESMExports();

		const first = a.save(7);
		await Promise.race([ready.promise, first]);
		assert.ok(owner, "the first writer reached publication with its claim");
		const second = b.save(9).finally(() => resume.resolve());
		const [saved] = await Promise.all([
			first,
			assert.rejects(second, { message: translate("price.changed") }),
		]);
		assert.equal(saved, true);
		assert.equal(competed, true);
		assert.equal((await editor(file, "a")).input, 7);
		assert.equal((await editor(file, "b")).input, firstSave ? 0 : 2);
		if (firstSave) assert.equal(fs.existsSync(backup), false);
		else assert.equal(read(backup), initial);
		assert.deepEqual(
			list(directory).sort(),
			firstSave ? ["models.json"] : ["models.json", "models.json.usage-backup"],
		);
	});
}

test("a fresh draft preserves the earlier change and backs up exactly the previous document", async t => {
	const { dir } = await fixture(t);
	const file = join(dir, "models.json");
	fs.writeFileSync(file, initial);
	const a = await editor(file, "a");
	assert.equal(await a.save(7), true);
	const first = read(file);
	const b = await editor(file, "b");
	assert.equal(await b.save(9), true);
	assert.equal((await editor(file, "a")).input, 7);
	const fresh = await editor(file, "b");
	assert.equal(fresh.input, 9);
	assert.equal(await fresh.save(9), false);
	assert.equal(read(`${file}.usage-backup`), first);
	assert.deepEqual(list(dir).sort(), ["models.json", "models.json.usage-backup"]);
});

test("invalid and stale first saves do not create a missing parent or a marker", async t => {
	const { dir, translate } = await fixture(t);
	const file = join(dir, "missing", "models.json");
	const a = await editor(file, "a");
	await assert.rejects(a.save(-1), {
		message: translate("price.nonNegative", { field: translate("column.input") }),
	});
	assert.deepEqual(list(dir), []);
	fs.mkdirSync(dirname(file));
	fs.writeFileSync(file, initial);
	const stale = await editor(file, "b");
	fs.rmSync(dirname(file), { recursive: true });
	await assert.rejects(stale.save(4), { message: translate("price.changed") });
	assert.deepEqual(list(dir), []);
});

for (const failure of ["backup", "replacement"]) {
	test(`failed ${failure} releases the price claim after pending cleanup and permits retry`, async t => {
		const { dir } = await fixture(t);
		const file = join(dir, "models.json");
		const backup = `${file}.usage-backup`;
		fs.writeFileSync(file, initial);
		const a = await editor(file, "a");
		const rename = io.rename;
		const rm = io.rm;
		let fail = true;
		let cleanups = 0;
		t.mock.method(io, "rename", async (from: fs.PathLike, to: fs.PathLike) => {
			if (fail && to === (failure === "backup" ? backup : file)) throw new Error("synthetic rename failure");
			await rename(from, to);
		});
		t.mock.method(io, "rm", async (...args: Parameters<typeof io.rm>) => {
			await rm(...args);
			assert.equal(markers(dir).length, 1);
			cleanups++;
		});
		syncBuiltinESMExports();
		await assert.rejects(a.save(7), /synthetic rename failure/);
		assert.equal(cleanups, 2);
		assert.equal(read(file), initial);
		assert.deepEqual(
			list(dir).sort(),
			failure === "backup" ? ["models.json"] : ["models.json", "models.json.usage-backup"],
		);
		fail = false;
		assert.equal(await a.save(7), true);
		assert.equal(read(backup), initial);
		assert.deepEqual(markers(dir), []);
	});
}

test("a foreign claim blocks only its target until proven gone, and is never reclaimed", async t => {
	const { dir, probes, errors, translate } = await fixture(t);
	const file = join(dir, "models.json");
	fs.writeFileSync(file, initial);
	const a = await editor(file, "a");
	const pid = process.pid === 12345 ? 12346 : 12345;
	const key = createHash("sha256").update("models.json").digest("hex");
	const peer = `.mpep-price-${key}.${pid}.${randomUUID().replaceAll("-", "")}`;
	fs.writeFileSync(join(dir, peer), "untouched", { flag: "wx" });
	for (const error of [undefined, "EPERM"]) {
		if (error) errors.set(pid, error);
		probes.length = 0;
		await assert.rejects(a.save(7), { message: translate("price.saveFailed") });
		assert.ok(probes.length > 0 && probes.length <= 32);
		assert.ok(probes.every(value => value === pid));
		assert.equal(read(file), initial);
		assert.deepEqual(markers(dir), [peer]);
	}
	const independent = await editor(join(dir, "other.json"), "a");
	assert.equal(await independent.save(5), true);
	errors.set(pid, "ESRCH");
	assert.equal(await a.save(7), true);
	assert.equal(read(`${file}.usage-backup`), initial);
	assert.deepEqual(markers(dir), [peer]);
	assert.equal(read(join(dir, peer)), "untouched");
});
