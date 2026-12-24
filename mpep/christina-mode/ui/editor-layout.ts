import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { ScrollView, type Component } from "@earendil-works/pi-tui";
import { readRenderedChildLayout } from "../../shared/rendered-child-layout.ts";

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface LayoutBox {
	component: Component;
	rect: Rect;
	clip: Rect;
	lines?: readonly string[];
	lineOffset?: number;
	children: readonly LayoutBox[];
}

interface EditorFrame {
	editor: CustomEditor;
	x: number;
	y: number;
	width: number;
	clip: Rect;
}

export function findChristinaEditorFrame(box: LayoutBox): EditorFrame | undefined {
	if (box.clip.height <= 0 || box.clip.width <= 0 || box.component instanceof ScrollView) return undefined;
	for (let index = box.children.length - 1; index >= 0; index--) {
		const frame = findChristinaEditorFrame(box.children[index]!);
		if (frame) return frame;
	}
	if (box.children.length > 0) return undefined;
	const { x, y, width } = box.rect;
	// The allocated rect can be shorter than the dock's rendered output. Validate
	// against the complete leaf, then apply Pi's cursor-following offset and clip.
	if (!Array.isArray(box.lines)) return undefined;
	const leaves = readRenderedChildLayout(box.component, width, box.lines.length);
	if (!leaves) return undefined;
	for (let index = leaves.length - 1; index >= 0; index--) {
		const { component, row, height } = leaves[index]!;
		if (!(component instanceof CustomEditor)) continue;
		const editorY = y - (box.lineOffset ?? 0) + row;
		const top = Math.max(box.clip.y, editorY);
		const bottom = Math.min(box.clip.y + box.clip.height, editorY + height);
		if (top < bottom) {
			return { editor: component, x, y: editorY, width, clip: { ...box.clip, y: top, height: bottom - top } };
		}
	}
	return undefined;
}
