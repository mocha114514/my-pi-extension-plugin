export interface MediaProbe {
	durationSeconds: number;
	/** Full-resolution display pixels after rotation. Audio-only tracks report zero dimensions and FPS. */
	width: number;
	height: number;
	/** Nominal/average rate for display, never a frame-to-time conversion. */
	sourceFps: number;
	hasAudio: boolean;
}

export interface MediaInterval {
	/** Seconds on the playback timeline, inclusive start and exclusive end. */
	startSeconds: number;
	endSeconds: number;
}

export interface FrameSize {
	width: number;
	height: number;
}

export type ReadFramesOptions = {
	/** Top-left origin in the full, display-oriented frame. Crop before applying size. */
	crop?: FrameSize & { x: number; y: number };
	size?: FrameSize;
} & (
	| { timestamps: readonly number[] }
	| { frameIndices: readonly number[] }
	| (MediaInterval & ({ fps: number } | { count: number }))
);

export interface ReadAudioOptions extends MediaInterval {
	/** Output samples per second per channel. Defaults to the source rate. */
	sampleRate?: number;
}

export interface MediaFrame {
	/** Actual source presentation time relative to playback start, not the requested sample time. */
	timestampSeconds: number;
	mimeType: "image/jpeg" | "image/png";
	data: Buffer;
}

export interface MediaAudio {
	/** The requested start on the playback timeline, even for a delayed audio track. */
	startSeconds: number;
	mimeType: string;
	data: Buffer;
}

/** A selection that needs source dimensions or duration can share the same probe
 * and read slot with the decoder. No probe or path is cached across requests. */
export interface VideoReader {
	readVideo(
		path: string,
		select: (source: MediaProbe) => ReadFramesOptions | undefined,
		signal?: AbortSignal,
	): Promise<{ source: MediaProbe; frames: MediaFrame[] }>;
}

export interface MediaReader {
	probe(path: string, signal?: AbortSignal): Promise<MediaProbe>;
	/** Returns display-oriented frames in time order. Sample slots sharing a frame return it once. */
	readFrames(path: string, options: ReadFramesOptions, signal?: AbortSignal): Promise<MediaFrame[]>;
	readAudio(path: string, options: ReadAudioOptions, signal?: AbortSignal): Promise<MediaAudio>;
}
