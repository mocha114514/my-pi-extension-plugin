export function isLocalExecutable(path: string): boolean;
export function resolveMediaBinaries(cacheDir: string): Promise<{ ffmpeg: string; ffprobe: string }>;
