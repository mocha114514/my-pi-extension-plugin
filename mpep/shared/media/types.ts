export interface MediaProbe {
	durationSeconds: number;
	/** Full-resolution display pixels after rotation. Audio-only tracks report zero dimensions and FPS. */
	width: number;
	height: number;
	/** Internal pixel width / height after rotation. Does not change the crop grid. */
	readonly sampleAspectRatio?: number;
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
	/** Measured output duration, including leading silence. Older injected readers may omit it. */
	pcmDurationSeconds?: number;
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

export interface TrackSelection {
	frames?: ReadFramesOptions;
	audio?: ReadAudioOptions;
	/** Optional, repeatable guard between batches. Throw only on a definite byte overflow. */
	checkFrameBytes?(minimumBytes: number): void;
	/** Validate the complete frame selection once, before decoding a second track. */
	validateFrames?(frames: readonly MediaFrame[]): void;
}

/** Private to one in-memory attachment. Keep the requested path to detect a
 * retargeted link as well as a modification of the original canonical file. */
export interface MediaFileVersion {
	readonly path: string;
	readonly file: string;
	readonly revision: string;
	expired?: boolean;
}

/** Authorize and select both tracks from one probe, within one read slot. */
export interface TrackReader {
	readTracks(
		path: string | MediaFileVersion,
		select: (source: MediaProbe) => TrackSelection,
		signal?: AbortSignal,
	): Promise<{
		source: MediaProbe;
		frames: MediaFrame[];
		audio?: MediaAudio;
		/** Only a bound read returns its input version, after the last check. */
		verified?: MediaFileVersion;
	}>;
}

export interface MediaReader {
	/** Older injected readers have no file identity contract. */
	readonly fileVersions?: true;
	probe(
		path: string,
		signal?: AbortSignal,
		onVerified?: (version: MediaFileVersion) => void,
	): Promise<MediaProbe>;
	/** Returns display-oriented frames in time order. Sample slots sharing a frame return it once. */
	readFrames(path: string, options: ReadFramesOptions, signal?: AbortSignal): Promise<MediaFrame[]>;
	readAudio(path: string, options: ReadAudioOptions, signal?: AbortSignal): Promise<MediaAudio>;
}
