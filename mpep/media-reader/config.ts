import { createModelRulesReader, type ModelFlagRules } from "../shared/model-flags.ts";

export type MediaRules = ModelFlagRules;

// Only an explicit model-level opt-in counts. The shared reader handles
// modelOverrides (including false) and provider-local model identities.
const reader = createModelRulesReader<MediaRules>("media reader rules", read => read("media-reader", "audio"));

export const emptyMediaRules = reader.empty;
export const parseMediaRules = reader.parse;
export const loadMediaRules = reader.load;
