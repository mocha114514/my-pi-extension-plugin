import type { MarkdownTransformContext, MarkdownTransformer } from "@earendil-works/pi-coding-agent";

/** Pi's createMarkdownTransform is private. Preserve its ordered, failure-isolated pipeline. */
export function transformMarkdown(
	transformers: readonly MarkdownTransformer[],
	markdown: string,
	context: MarkdownTransformContext,
): string {
	for (const transformer of transformers) {
		try {
			const transformed = transformer(markdown, context);
			if (typeof transformed === "string") markdown = transformed;
		} catch {
			// One extension must not prevent the following transformers from running.
		}
	}
	return markdown;
}
