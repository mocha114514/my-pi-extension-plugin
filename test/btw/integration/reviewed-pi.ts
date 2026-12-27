import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Check the SDK actually loaded by the test, independently of BTW's release pins. */
export function assertReviewedPiVersion(root: string, version: string): void {
    const name = "@earendil-works/pi-coding-agent";
    const file = join(root, "node_modules", name, "package.json");
    const installed = JSON.parse(readFileSync(file, "utf8"));

    assert.equal(installed.name, name);
    assert.equal(version, installed.version, "Pi SDK and installed package versions differ");
    assert.ok(version === "1.11.0" || version === "1.12.0", `Unreviewed Pi version: ${version}`);
}
