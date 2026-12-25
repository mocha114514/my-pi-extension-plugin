// Line-scoped terminal decoding for captured stderr, not a terminal emulator.
// Only the diagnostic raw field needs the spelling of a short sequence. The
// parser never inspects that spelling again or publishes it as visible text.
const MAX_RAW_CONTROL = 4096;

type State = "text" | "escape" | "escapeIntermediate" | "csi" | "csiIntermediate" | "string" | "stringEscape";

export class TerminalLogFilter {
	private state: State = "text";
	private bellTerminated = false;
	private rawControl: string | undefined = "";

	get expectsBell(): boolean {
		return this.bellTerminated && (this.state === "string" || this.state === "stringEscape");
	}

	reset(): void {
		this.state = "text";
		this.bellTerminated = false;
		this.rawControl = "";
	}

	/** Append visible runs immediately, even while the current line is still open. */
	append(entry: { raw: string; plain: string }, fragment: string): void {
		let start = 0;
		for (let i = 0; i < fragment.length; i++) {
			const code = fragment.charCodeAt(i);
			if (!this.consume(code)) continue;

			if (i > start) {
				const visible = fragment.slice(start, i);
				entry.plain += visible;
				entry.raw += visible;
			}
			start = i + 1;

			// Once oversized, drop the entire raw sequence but keep consuming
			// through its terminator. Never reinterpret the tail as a new log.
			if (this.rawControl !== undefined) {
				this.rawControl = this.rawControl.length < MAX_RAW_CONTROL
					? this.rawControl + fragment[i]
					: undefined;
			}
			if (this.state === "text") {
				if (this.rawControl) entry.raw += this.rawControl;
				this.rawControl = "";
			}
		}
		if (start < fragment.length) {
			const visible = fragment.slice(start);
			entry.plain += visible;
			entry.raw += visible;
		}
	}

	/** True consumes a control code unit. False leaves it in the visible run. */
	private consume(code: number): boolean {
		// Preserve horizontal tabs. CR and LF were already handled by the line buffer.
		if (this.state === "text") {
			if (code === 9 || (code >= 0x20 && code < 0x7f) || code >= 0xa0) return false;
		}
		if (code === 0x18 || code === 0x1a || code === 0x9c) {
			this.state = "text"; // CAN, SUB, or the single-character ST.
			return true;
		}
		if (this.state === "string" || this.state === "stringEscape") {
			// ST consists of ESC and backslash, possibly in different writes.
			if ((this.state === "stringEscape" && code === 0x5c) || (code === 7 && this.bellTerminated)) {
				this.state = "text";
			} else {
				this.state = code === 0x1b ? "stringEscape" : "string";
			}
			return true;
		}
		if (code === 0x1b) {
			this.state = "escape";
			return true;
		}
		// ESC followed by 0x40..0x5f is the 7-bit spelling of a C1 control.
		if ((this.state === "escape" && code >= 0x40 && code <= 0x5f) || (code >= 0x80 && code <= 0x9f)) {
			const c1 = code < 0x80 ? code + 0x40 : code;
			if (c1 === 0x9b) {
				this.state = "csi";
			} else if (c1 === 0x9d || c1 === 0x9f || c1 === 0x90 || c1 === 0x98 || c1 === 0x9e) {
				this.state = "string";
				// Match Pi's BEL support for OSC and APC. DCS, SOS and PM use ST.
				this.bellTerminated = c1 === 0x9d || c1 === 0x9f;
			} else {
				this.state = "text";
			}
			return true;
		}
		if (code < 0x20 || code === 0x7f) return true;

		// CSI parameters precede intermediates. End at the first valid final
		// byte, not the next letter that happens to be a known color command.
		if (this.state === "csi" && code >= 0x30 && code <= 0x3f) return true;
		const csi = this.state === "csi" || this.state === "csiIntermediate";
		if (code < 0x30) {
			this.state = csi ? "csiIntermediate" : "escapeIntermediate";
		} else if (code <= 0x7e && (!csi || code >= 0x40)) {
			this.state = "text";
		} else {
			// Invalid grammar: discard the unfinished prefix, not this text.
			this.reset();
			return false;
		}
		return true;
	}
}
