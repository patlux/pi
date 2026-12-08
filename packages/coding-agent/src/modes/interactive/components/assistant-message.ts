import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	MouseRegion,
	Spacer,
	Text,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { getMarkdownTheme, theme } from "../theme/theme.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/**
 * A Markdown block of the last update. The next update reuses it at the same position for the same kind of content, so
 * a streamed answer keeps the blocks it already rendered, also once the stream ends.
 */
interface MarkdownSlot {
	kind: "text" | "thinking";
	markdown: Markdown;
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private hideThinkingBlock: boolean;
	private markdownTheme: MarkdownTheme;
	private hiddenThinkingLabel: string;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private lastMessage?: AssistantMessage;
	private hasToolCalls = false;
	private isStreaming = false;
	private messageId?: string;
	private timestamp?: string;
	private thinkingVisibilityOverrides = new Map<number, boolean>();
	private markdownSlots: MarkdownSlot[] = [];
	private spacerSlots: Spacer[] = [];
	private thinkingRegionSlots: Array<{ child: Component; region: MouseRegion }> = [];
	private hiddenThinkingTextSlots: Array<{ styledLabel: string; outputPad: number; text: Text }> = [];
	private statusTextSlot?: { styledText: string; outputPad: number; text: Text };
	private zoneLines?: { source: readonly string[]; lines: string[] };
	private renderCacheEvicted = false;

	constructor(
		message?: AssistantMessage,
		hideThinkingBlock = false,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		hiddenThinkingLabel = "Thinking...",
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
		messageId?: string,
		timestamp?: string,
	) {
		super();

		this.hideThinkingBlock = hideThinkingBlock;
		this.markdownTheme = markdownTheme;
		this.hiddenThinkingLabel = hiddenThinkingLabel;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;
		this.messageId = messageId;
		this.timestamp = timestamp;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		this.zoneLines = undefined;
		this.renderCacheEvicted = false;
		super.invalidate();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	/**
	 * Release cached Markdown/text subtrees and rendered lines without eagerly rebuilding.
	 * The next render() transparently rebuilds from `lastMessage` if this row is shown again.
	 */
	evictRenderCache(): void {
		this.zoneLines = undefined;
		this.renderCacheEvicted = true;
		this.contentContainer.clear();
		this.markdownSlots = [];
		this.spacerSlots = [];
		this.thinkingRegionSlots = [];
		this.hiddenThinkingTextSlots = [];
		this.statusTextSlot = undefined;
		super.invalidate();
	}

	setHideThinkingBlock(hide: boolean): void {
		this.hideThinkingBlock = hide;
		this.thinkingVisibilityOverrides.clear();
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setHiddenThinkingLabel(label: string): void {
		this.hiddenThinkingLabel = label;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		// Markdown and Text take their padding at construction.
		this.markdownSlots = [];
		this.thinkingRegionSlots = [];
		this.hiddenThinkingTextSlots = [];
		this.statusTextSlot = undefined;
		if (this.lastMessage) {
			this.updateContent(this.lastMessage);
		}
	}

	override render(width: number): readonly string[] {
		if (this.renderCacheEvicted) {
			this.renderCacheEvicted = false;
			if (this.lastMessage) {
				this.updateContent(this.lastMessage);
			}
		}
		const lines = super.render(width);
		if (this.hasToolCalls || lines.length === 0) {
			return lines;
		}

		// Container output is shared across frames; copy it once per change instead of mutating it.
		if (this.zoneLines?.source !== lines) {
			const zoned = [...lines];
			zoned[0] = OSC133_ZONE_START + zoned[0];
			zoned[zoned.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + zoned[zoned.length - 1];
			this.zoneLines = { source: lines, lines: zoned };
		}
		return this.zoneLines.lines;
	}

	updateContent(message: AssistantMessage, isStreaming = this.isStreaming): void {
		this.renderCacheEvicted = false;
		this.lastMessage = message;
		this.isStreaming = isStreaming;

		const previousSlots = this.markdownSlots;
		this.markdownSlots = [];
		const markdownBlock = (kind: MarkdownSlot["kind"], text: string, create: () => Markdown): Markdown => {
			const slot = previousSlots[this.markdownSlots.length];
			const markdown = slot?.kind === kind ? slot.markdown : create();
			markdown.setText(text);
			this.markdownSlots.push({ kind, markdown });
			return markdown;
		};

		const nextChildren: Component[] = [];
		let spacerIndex = 0;
		const nextSpacer = (): Spacer => {
			let spacer = this.spacerSlots[spacerIndex];
			if (!spacer) {
				spacer = new Spacer(1);
				this.spacerSlots[spacerIndex] = spacer;
			}
			spacerIndex++;
			return spacer;
		};

		// Spacers are added lazily, right before the next visible content block. This puts a blank
		// line before the first visible block and after each visible thinking run that is followed
		// by more visible content, while hidden thinking runs without a label contribute nothing.
		let needsSpacer = true;
		const addVisibleChild = (child: Component) => {
			if (needsSpacer) {
				nextChildren.push(nextSpacer());
				needsSpacer = false;
			}
			nextChildren.push(child);
		};

		const hasMarkdownTransformers = this.markdownTransformers.length > 0;

		// Render content in order
		let thinkingRunIndex = 0;
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "text" && content.text.trim()) {
				// Assistant text messages with no background - trim the text
				// Set paddingY=0 to avoid extra spacing before tool executions
				const text = content.text.trim();
				addVisibleChild(
					markdownBlock(
						"text",
						text,
						() =>
							new Markdown(
								text,
								this.outputPad,
								0,
								this.markdownTheme,
								undefined,
								hasMarkdownTransformers
									? {
											transform: createMarkdownTransform(
												"assistant",
												() => this.isStreaming,
												this.markdownTransformers,
												this.messageId,
												this.timestamp,
											),
										}
									: undefined,
							),
					),
				);
			} else if (content.type === "thinking") {
				const thinkingBlocks: string[] = [];
				for (; i < message.content.length; i++) {
					const thinkingContent = message.content[i];
					if (thinkingContent.type !== "thinking") {
						break;
					}
					const thinking = thinkingContent.thinking.trim();
					if (thinking) {
						thinkingBlocks.push(thinking);
					}
				}
				i--;

				if (thinkingBlocks.length === 0) {
					continue;
				}

				const runIndex = thinkingRunIndex++;
				const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
				// A hidden run with an empty label renders nothing, including no spacing.
				if (hidden && !this.hiddenThinkingLabel.trim()) {
					continue;
				}
				let thinkingComponent: Component;
				if (hidden) {
					const styledLabel = theme.italic(theme.fg("thinkingText", this.hiddenThinkingLabel));
					const existingTextSlot = this.hiddenThinkingTextSlots[runIndex];
					if (existingTextSlot?.styledLabel === styledLabel && existingTextSlot.outputPad === this.outputPad) {
						thinkingComponent = existingTextSlot.text;
					} else {
						const text = new Text(styledLabel, this.outputPad, 0);
						this.hiddenThinkingTextSlots[runIndex] = { styledLabel, outputPad: this.outputPad, text };
						thinkingComponent = text;
					}
				} else {
					const thinking = thinkingBlocks.join("\n\n");
					thinkingComponent = markdownBlock(
						"thinking",
						thinking,
						() =>
							new Markdown(
								thinking,
								this.outputPad,
								0,
								this.markdownTheme,
								{
									color: (text: string) => theme.fg("thinkingText", text),
									italic: true,
								},
								hasMarkdownTransformers
									? {
											transform: createMarkdownTransform(
												"assistant-thinking",
												() => this.isStreaming,
												this.markdownTransformers,
												this.messageId,
												this.timestamp,
											),
										}
									: undefined,
							),
					);
				}
				const existingRegionSlot = this.thinkingRegionSlots[runIndex];
				let thinkingRegion: MouseRegion;
				if (existingRegionSlot?.child === thinkingComponent) {
					thinkingRegion = existingRegionSlot.region;
				} else {
					thinkingRegion = new MouseRegion(thinkingComponent, (event) => {
						if (event.type !== "click" || event.button !== "left") return undefined;
						const currentlyHidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
						this.thinkingVisibilityOverrides.set(runIndex, !currentlyHidden);
						if (this.lastMessage) this.updateContent(this.lastMessage);
						return { handled: true };
					});
					this.thinkingRegionSlots[runIndex] = { child: thinkingComponent, region: thinkingRegion };
				}
				addVisibleChild(thinkingRegion);
				// Add spacing only when another visible assistant content block follows.
				// This avoids a superfluous blank line before separately-rendered tool execution blocks.
				needsSpacer = true;
			}
		}

		// Check if incomplete/failed - show after partial content.
		// For aborted/error tool calls, tool execution components show the error.
		// Length stops can happen before a tool call is complete, so surface them here too.
		const hasToolCalls = message.content.some((c) => c.type === "toolCall");
		this.hasToolCalls = hasToolCalls;
		let statusStyledText: string | undefined;
		if (message.stopReason === "length") {
			statusStyledText = theme.fg("error", "Response was truncated before completion.");
		} else if (!hasToolCalls) {
			if (message.stopReason === "aborted") {
				const abortMessage =
					message.errorMessage && message.errorMessage !== "Request was aborted"
						? message.errorMessage
						: "Operation aborted";
				statusStyledText = theme.fg("error", abortMessage);
			} else if (message.stopReason === "error") {
				const errorMsg = message.errorMessage || "Unknown error";
				statusStyledText = theme.fg("error", `Error: ${errorMsg}`);
			}
		}
		if (statusStyledText !== undefined) {
			let statusText: Text;
			if (this.statusTextSlot?.styledText === statusStyledText && this.statusTextSlot.outputPad === this.outputPad) {
				statusText = this.statusTextSlot.text;
			} else {
				statusText = new Text(statusStyledText, this.outputPad, 0);
				this.statusTextSlot = { styledText: statusStyledText, outputPad: this.outputPad, text: statusText };
			}
			nextChildren.push(nextSpacer());
			nextChildren.push(statusText);
		} else {
			this.statusTextSlot = undefined;
		}

		if (this.spacerSlots.length > spacerIndex) {
			this.spacerSlots.length = spacerIndex;
		}
		if (this.thinkingRegionSlots.length > thinkingRunIndex) {
			this.thinkingRegionSlots.length = thinkingRunIndex;
		}
		if (this.hiddenThinkingTextSlots.length > thinkingRunIndex) {
			this.hiddenThinkingTextSlots.length = thinkingRunIndex;
		}

		const currentChildren = this.contentContainer.children;
		let childrenChanged = currentChildren.length !== nextChildren.length;
		if (!childrenChanged) {
			for (let i = 0; i < nextChildren.length; i++) {
				if (currentChildren[i] !== nextChildren[i]) {
					childrenChanged = true;
					break;
				}
			}
		}
		if (childrenChanged) {
			this.contentContainer.clear();
			for (const child of nextChildren) {
				this.contentContainer.addChild(child);
			}
		}
	}
}
