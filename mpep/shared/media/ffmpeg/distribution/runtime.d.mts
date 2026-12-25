export function isLocalExecutable(path: string): boolean;
export function resolveMediaBinaries(cacheDir: string, signal?: AbortSignal): Promise<{ ffmpeg: string; ffprobe: string }>;
