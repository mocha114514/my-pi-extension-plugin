interface RepairOptions {
	cacheDir: string;
	locale: string;
	automatic: boolean;
	signal: AbortSignal;
	warn: (instructions: string, supported: boolean) => void;
	confirm: (plan: { version: string; target: string; tools: string; bytes: number }) => Promise<boolean>;
	onProgress: (tool: string, percent: number) => void;
}

export function requestRepair(options: RepairOptions): Promise<
	| { state: "quiet" | "ready" | "installed" | "busy" }
	| { state: "network" | "storage" | "timeout" | "integrity"; manual: string }
	| { state: "http"; status: number; manual: string }
>;
