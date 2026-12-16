/** PrimeNG can set aria-modal even on non-modal dialogs. Only a live modal mask owns the map. */
export function drawingBlockedByModal(): boolean {
    return Array.from(document.querySelectorAll('.p-dialog-mask.p-overlay-mask .p-dialog'))
        .some(dialog => dialog.getClientRects().length > 0);
}

/** Limit history ownership to actual drawing controls, excluding the menubar slot and its siblings. */
export function drawingSurface(element: Element | null): boolean {
    return !!element?.closest('.drawing-toolbar,.drawing-launcher,drawing-tray,.drawing-helper');
}
