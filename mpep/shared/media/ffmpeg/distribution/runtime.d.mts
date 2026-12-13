export function resolveMediaBinaries(cacheDir: string): Promise<{ ffmpeg: string; ffprobe: string }>;
export function notifyIfMissing(cacheDir: string, notify: (message: string) => void, locale: string): Promise<void>;
