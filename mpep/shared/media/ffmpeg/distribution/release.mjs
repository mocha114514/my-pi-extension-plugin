import { isAbsolute, join, resolve } from "node:path";

// Shaka build 2 of FFmpeg 8.1.2. Pin GitHub's per-asset size and SHA-256, not
// the MD5s in the release notes or a checksum fetched alongside the download.
// https://api.github.com/repos/shaka-project/static-ffmpeg-binaries/releases/tags/n8.1.2-2
export const RELEASE = "n8.1.2-2";
const source = `https://github.com/shaka-project/static-ffmpeg-binaries/releases/download/${RELEASE}`;
const builds = {
	"win32-x64": {
		suffix: "win-x64.exe",
		ffmpeg: [53738496, "e86f2793c73ae6ab4256428a7b5a75a3d323fcd743a7272a948e77f916a87da0"],
		ffprobe: [53534208, "ec5099f30ff7b151ef6db4b2d4e7fcc97660c8b82a184567daa4c8eb6ed2eb5a"],
	},
	// The unsuffixed Linux assets are static, unlike the Ubuntu-specific builds.
	"linux-x64": {
		suffix: "linux-x64",
		ffmpeg: [48299480, "9eac5b2b5076db5ff853a6fa0dcd6b8de7d0cac8481eadda6c47cd935825f1ee"],
		ffprobe: [48090488, "065d3c56926052a76e884c4e4b51b7d95248da9391ab7effdcca6b94ceab98cf"],
	},
	"linux-arm64": {
		suffix: "linux-arm64",
		ffmpeg: [36523320, "6e7b1d7d1aa8c35e3fedd78a140aa0968717aeb7386ecfb0ee00773d9f0a4503"],
		ffprobe: [36326648, "fd2aca1456f0261cabef4514b6d97a70fa342003347f51b39c473dd364328089"],
	},
	"darwin-x64": {
		suffix: "osx-x64",
		ffmpeg: [42745472, "241c8d5718ceb8b6741887cc13b70cf2b07bf5393356407c83fafe798d0b0930"],
		ffprobe: [42555344, "c5a93f563e7b3e27b73af99aaa1b06db4140c6ed2ae0e1baa2819f648b0dc87e"],
	},
	"darwin-arm64": {
		suffix: "osx-arm64",
		ffmpeg: [34833592, "bae78d9849a6e99eadcc83872f4de68adbd149d0847290bbada612d25c12f15e"],
		ffprobe: [34641944, "e510a6099182ab55ab062f7e29d3662e587a954a39d0bbae0c6aa3ad110b5478"],
	},
};

// Apply the same lexical gate before touching the cache and before spawning.
// A network path must not be probed, downloaded to, or advertised as ready.
export function isLocalExecutable(path) {
	return isAbsolute(path) && !/^[\\/]{2}/.test(path);
}

export function hasLocalPaths({ directory, files }) {
	return isLocalExecutable(directory) && files.every(file => isLocalExecutable(file.path));
}

export function distributionFor(cacheDir, platform = process.platform, arch = process.arch) {
	const target = `${platform}-${arch}`;
	const windows = platform === "win32";
	// Keep the rejected spelling: POSIX resolve() would collapse a leading //.
	if (/^[\\/]{2}/.test(cacheDir)) return { directory: cacheDir, target, windows, files: [] };
	const directory = resolve(cacheDir, "dependencies", "ffmpeg", RELEASE, target);
	const build = builds[target];
	const files = build ? ["ffmpeg", "ffprobe"].map(tool => {
		const [size, sha256] = build[tool];
		return {
			tool, size, sha256,
			url: `${source}/${tool}-${build.suffix}`,
			path: join(directory, windows ? `${tool}.exe` : tool),
		};
	}) : [];
	return { directory, target, windows, files };
}

function shellQuote(path) {
	return `'${path.replaceAll("'", "'\\''")}'`;
}

// Full paths belong in user-facing instructions, never in tool errors.
export function manualInstructions(distribution, locale = "en") {
	const { target, windows, files } = distribution;
	const label = `MPEP: FFmpeg + ffprobe ${RELEASE} (${target})`;
	const zh = locale === "zh-CN";
	if (!hasLocalPaths(distribution)) {
		return zh ? `${label} 需要本地缓存目录。请使用本地 --agent-dir。`
			: `${label} requires a local cache. Use a local --agent-dir.`;
	}
	if (!files.length) {
		return zh ? `${label} 不支持此平台，媒体功能不可用。` : `${label} is unsupported. Media features are unavailable.`;
	}
	const lines = [
		zh ? `${label} 不可用。请下载并按以下完整路径保存，缺少的目录请先创建：`
			: `${label} unavailable. Download and save as shown (create missing directories first):`,
		...files.map(file => `${file.url}\n  → ${file.path}`),
	];
	if (!windows) lines.push(`chmod u+x ${files.map(file => shellQuote(file.path)).join(" ")}`);
	return lines.join("\n");
}
