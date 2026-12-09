import type { InspectionHtmlPresentation } from "./inspection-html.presentation";
import type { InspectionValueBubble } from "./inspection.model";

const GAP_PX = 8;
const MARGIN_PX = 4;
const MAX_WIDTH_PX = 1024;
const PREFERRED_WIDTH_PX = 720;

/**
 * An inspection tree owns one value preview. Put its element under the document
 * body so a floating panel or the virtual scroller cannot clip a long value.
 * The tree supplies the same sanitized HTML and bubble colours it uses for its rows.
 */
export class InspectionValuePopover {
    private host?: HTMLElement;
    private element?: HTMLDivElement;
    private frame?: number;

    constructor(
        private readonly formattedHtml: (value: string) => InspectionHtmlPresentation | undefined,
        private readonly classes: (bubble: InspectionValueBubble) => Record<string, boolean>
    ) {}

    /** Tear down the pending alignment and the body content when the owning tree closes. */
    destroy(): void {
        this.hide();
        this.host?.remove();
        this.element = undefined;
        this.host = undefined;
    }

    /** Builds a non-interactive formatted HTML preview in the shared body-level popover. */
    showHtml(cell: HTMLElement, presentation: InspectionHtmlPresentation): void {
        const content = document.createElement("div");
        content.className = "inspection-value-html-popover-content";
        content.innerHTML = presentation.html;
        this.showContent(cell, content);
    }

    /** Builds the value-bubble popover under document.body so undocked dialogs cannot clip it. */
    showBubbles(cell: HTMLElement, bubbles: readonly InspectionValueBubble[]): void {
        const content = document.createElement("div");
        content.className = "inspection-value-bubble-popover-content";
        for (const bubble of bubbles) {
            content.appendChild(this.bubbleNode(bubble));
        }
        this.showContent(cell, content);
    }

    /** Installs and positions content in the tree’s body-level value popover. */
    private showContent(cell: HTMLElement, content: HTMLElement): void {
        const container = this.ensureElement();
        container.replaceChildren(content);
        container.style.visibility = "hidden";
        container.style.display = "block";
        container.style.width = "";
        container.style.maxWidth = `${PREFERRED_WIDTH_PX}px`;
        this.align(cell);
        if (this.frame !== undefined) {
            window.cancelAnimationFrame(this.frame);
        }
        this.frame = window.requestAnimationFrame(() => {
            this.frame = undefined;
            this.align(cell);
        });
    }

    /** Returns the tree’s body-level popover element used for structured value previews. */
    private ensureElement(): HTMLDivElement {
        if (this.element) {
            return this.element;
        }
        const element = document.createElement("div");
        element.className = "inspection-value-bubble-popover";
        element.style.display = "none";
        const host = document.createElement("inspection-tree");
        host.className = "inspection-value-bubble-popover-host";
        host.appendChild(element);
        document.body.appendChild(host);
        this.host = host;
        this.element = element;
        return element;
    }

    /** Converts one bubble tree to non-interactive popover DOM while reusing normal bubble styling. */
    private bubbleNode(bubble: InspectionValueBubble): HTMLElement {
        if (bubble.children?.length) {
            const group = document.createElement("span");
            group.className = "inspection-value-bubble-group inspection-value-bubble-popover-group";
            for (const child of bubble.children) {
                group.appendChild(this.leafNode(child));
            }
            return group;
        }
        return this.leafNode(bubble);
    }

    /** Converts one leaf bubble to a styled non-interactive popover item. */
    private leafNode(bubble: InspectionValueBubble): HTMLElement {
        const item = document.createElement("span");
        const formatted = this.formattedHtml(bubble.label);
        if (formatted) {
            item.classList.add("inspection-value-html-popover-content");
            item.innerHTML = formatted.html;
            return item;
        }
        item.classList.add("inspection-value-bubble", "inspection-value-bubble-popover-item");
        for (const [className, enabled] of Object.entries(this.classes(bubble))) {
            if (enabled) {
                item.classList.add(className);
            }
        }
        item.textContent = bubble.label;
        return item;
    }

    /** Hides and detaches transient state for the body-level value-bubble popover. */
    hide(): void {
        if (this.frame !== undefined) {
            window.cancelAnimationFrame(this.frame);
            this.frame = undefined;
        }
        if (this.element) {
            this.element.style.display = "none";
        }
    }

    /** Repositions the value popover to the left of the inspected value cell without covering it. */
    private align(cell: HTMLElement): void {
        const container = this.element;
        if (!container || container.style.display === "none") {
            return;
        }
        const cellRect = cell.getBoundingClientRect();
        const desiredWidth = Math.min(
            container.scrollWidth || PREFERRED_WIDTH_PX,
            MAX_WIDTH_PX
        );
        const placement = this.placement(cellRect, desiredWidth);
        container.style.maxWidth = `${placement.maxWidth}px`;
        if (placement.width === undefined) {
            container.style.width = "";
        } else {
            container.style.width = `${placement.width}px`;
        }
        const top = Math.min(
            Math.max(MARGIN_PX, cellRect.top + cellRect.height / 2 - container.offsetHeight / 2),
            Math.max(MARGIN_PX, window.innerHeight - container.offsetHeight - MARGIN_PX)
        );
        container.style.left = `${placement.left}px`;
        container.style.top = `${top}px`;
        container.style.visibility = "visible";
    }

    /** Computes left-side placement and width for a value bubble popover without overlapping the source cell. */
    private placement(cellRect: DOMRect, desiredWidth: number): {
        left: number;
        maxWidth: number;
        width: number | undefined;
    } {
        const leftSpace = Math.max(1, cellRect.left - GAP_PX - MARGIN_PX);
        const maxWidth = Math.max(1, Math.min(MAX_WIDTH_PX, leftSpace));
        const width = desiredWidth > maxWidth ? maxWidth : undefined;
        const renderedWidth = width ?? Math.min(desiredWidth, maxWidth);
        const left = Math.max(
            MARGIN_PX,
            Math.min(
                cellRect.left - renderedWidth - GAP_PX,
                window.innerWidth - renderedWidth - MARGIN_PX
            )
        );
        return {
            left,
            maxWidth,
            width
        };
    }
}
