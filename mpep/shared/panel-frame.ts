// Keep frame glyphs unstyled. Each panel owns its layout and applies the theme's accent color.
export const panelFrame = {
	color: "accent",
	topLeft: "╭",
	topRight: "╮",
	bottomLeft: "╰",
	bottomRight: "╯",
	side: "│",
	horizontal: "─",

	line(length: number): string {
		return panelFrame.horizontal.repeat(Math.max(0, length));
	},

	top(inner: string): string {
		return panelFrame.topLeft + inner + panelFrame.topRight;
	},

	bottom(inner: string): string {
		return panelFrame.bottomLeft + inner + panelFrame.bottomRight;
	},

	divider(inner: string): string {
		return `├${inner}┤`;
	},
} as const;
