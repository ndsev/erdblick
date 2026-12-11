/** Small pointer-captured move lifecycle. Owners retain placement, bounds and persistence policy. */
export class AppDragController {
    private session?: {
        pointerId: number;
        handle: HTMLElement;
        x: number;
        y: number;
        left: number;
        top: number;
    };
    get active(): boolean {
        return !!this.session;
    }
    begin(event: PointerEvent, handle: HTMLElement, position: {left: number; top: number}): boolean {
        if (event.button !== 0 || this.session) return false;
        event.preventDefault();
        event.stopPropagation();
        this.session = {
            pointerId: event.pointerId,
            handle,
            x: event.clientX,
            y: event.clientY,
            left: position.left,
            top: position.top
        };
        handle.setPointerCapture(event.pointerId);
        return true;
    }
    move(event: PointerEvent): {left: number; top: number} | undefined {
        const session = this.session;
        if (!session || session.pointerId !== event.pointerId) return undefined;
        event.preventDefault();
        event.stopPropagation();
        return {left: session.left + event.clientX - session.x, top: session.top + event.clientY - session.y};
    }
    finish(event?: PointerEvent): boolean {
        const session = this.session;
        if (!session || (event && event.pointerId !== session.pointerId)) return false;
        this.session = undefined;
        if (session.handle.hasPointerCapture(session.pointerId))
            session.handle.releasePointerCapture(session.pointerId);
        return true;
    }
}
