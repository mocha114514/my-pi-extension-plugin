import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getCacheDir } from "../shared/paths.ts";

const SAMPLE_RATE = 22050;

// Keep the final bubble from v1's seeded sequence, without the other 15 or the gaps.
const BUBBLE_SAMPLES = 1911; // ~87 ms at 22.05 kHz
const START_HZ = 511.25081481877714;
const END_HZ = 1252.600207500905;

/** Renders a single upward chirp with the original attack and exponential decay. */
export function synthesizeBubbleSamples(): Int16Array {
	const samples = new Float64Array(BUBBLE_SAMPLES);
	const rampSamples = Math.round(0.004 * SAMPLE_RATE);
	const decayTau = samples.length / 3;
	let phase = 0;

	for (let n = 0; n < samples.length; n++) {
		const freq = START_HZ * Math.pow(END_HZ / START_HZ, n / samples.length);
		phase += (2 * Math.PI * freq) / SAMPLE_RATE;

		// Mirror the 4 ms attack at the end so playback stops at silence, not mid-wave.
		const ramp = Math.min(1, n / rampSamples, (samples.length - 1 - n) / rampSamples);
		samples[n] = Math.sin(phase) * ramp * Math.exp(-n / decayTau);
	}
	return normalize(samples);
}

/** Scales the peak to 80% of full scale. */
function normalize(mix: Float64Array): Int16Array {
	let peak = 0;
	for (const sample of mix) peak = Math.max(peak, Math.abs(sample));
	const scale = peak > 0 ? (0.8 * 32767) / peak : 0;
	const out = new Int16Array(mix.length);
	for (let i = 0; i < mix.length; i++) out[i] = Math.round(mix[i] * scale);
	return out;
}

/** Encodes 16-bit mono PCM samples as a RIFF/WAVE buffer. */
export function encodeWav(samples: Int16Array): Buffer {
	const dataSize = samples.length * 2;
	const buffer = Buffer.alloc(44 + dataSize);
	buffer.write("RIFF", 0, "ascii");
	buffer.writeUInt32LE(36 + dataSize, 4);
	buffer.write("WAVEfmt ", 8, "ascii");
	buffer.writeUInt32LE(16, 16); // PCM header size
	buffer.writeUInt16LE(1, 20); // PCM format
	buffer.writeUInt16LE(1, 22); // mono
	buffer.writeUInt32LE(SAMPLE_RATE, 24);
	buffer.writeUInt32LE(SAMPLE_RATE * 2, 28); // byte rate
	buffer.writeUInt16LE(2, 32); // block align
	buffer.writeUInt16LE(16, 34); // bits per sample
	buffer.write("data", 36, "ascii");
	buffer.writeUInt32LE(dataSize, 40);
	for (let i = 0; i < samples.length; i++) buffer.writeInt16LE(samples[i], 44 + i * 2);
	return buffer;
}

const SOUND_DIR = "turn-notify";
// Bump this version whenever the synthesis parameters change: the cached file is
// keyed by name, and an unchanged duration would otherwise keep the stale WAV.
const SOUND_VERSION = 2;
const SOUND_FILE = `bubble-v${SOUND_VERSION}.wav`;
const EXPECTED_SIZE = 44 + BUBBLE_SAMPLES * 2;

/**
 * Writes the synthesized chime into the cache directory once and reuses it
 * afterwards. Returns undefined on any I/O failure, so callers can fall back
 * to the platform's built-in notification sound.
 */
export function ensureBubbleSound(cacheDir: string = getCacheDir()): string | undefined {
	try {
		const path = join(cacheDir, SOUND_DIR, SOUND_FILE);
		if (!existsSync(path) || statSync(path).size !== EXPECTED_SIZE) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, encodeWav(synthesizeBubbleSamples()));
		}
		return path;
	} catch {
		return undefined;
	}
}
