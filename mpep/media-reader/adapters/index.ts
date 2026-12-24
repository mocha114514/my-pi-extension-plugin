import type { ApplyToolAudio } from "../../shared/tool-audio.ts";
import { applyGenerateContentAudio, applyInteractionsAudio } from "./google.ts";
import { applyChatAudio, applyResponsesAudio } from "./openai.ts";

/** The same lookup gates both the advertised audio parameter and the wire conversion. */
export function getAudioAdapter(api: string): ApplyToolAudio | undefined {
	switch (api) {
		case "openai-responses": return applyResponsesAudio;
		case "openai-completions": return applyChatAudio;
		case "google-generative-ai":
		case "google-vertex": return applyGenerateContentAudio;
		case "google-interactions": return applyInteractionsAudio;
		default: return undefined;
	}
}
