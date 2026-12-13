import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

// Neither importing this file nor loading a Pi extension may start a download.
// Keep even module-load failures inside the optional postinstall boundary.
if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
	try {
		const { postinstall } = await import("./installer.mjs");
		await postinstall({ cwd: process.cwd(), env: process.env, home: homedir(), warn: console.warn });
	} catch (error) {
		console.warn("MPEP: optional FFmpeg installation failed:", error.message);
	}
}
