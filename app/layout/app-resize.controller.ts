import {
    AppDialogBounds,
    AppDialogResizeHandle,
    AppDialogResizeLimits,
    resizeAppDialogBounds
} from './app-dialog-resize.util';

/** Pointer capture and body styles shared by dialogs and the drawing tray. Owners supply bounds. */
export class AppResizeController {
    private session?: {
        pointerId: number;
        handle: HTMLElement;
        corner: AppDialogResizeHandle;
        x: number;
        y: number;
        bounds: AppDialogBounds;
        cursor: string;
        userSelect: string;
    };
    get active(): boolean {
        return !!this.session;
    }
    begin(
        event: PointerEvent,
        handle: HTMLElement,
        corner: AppDialogResizeHandle,
        bounds: AppDialogBounds
    ): boolean {
        if (event.button !== 0 || this.session) return false;
        event.preventDefault();
        event.stopPropagation();
        this.session = {
            pointerId: event.pointerId,
            handle,
            corner,
            x: event.clientX,
            y: event.clientY,
            bounds,
            cursor: document.body.style.cursor,
            userSelect: document.body.style.userSelect
        };
        document.body.style.cursor = getComputedStyle(handle).cursor;
        document.body.style.userSelect = 'none';
        handle.setPointerCapture(event.pointerId);
        return true;
    }
    move(event: PointerEvent, limits: AppDialogResizeLimits): AppDialogBounds | undefined {
        const session = this.session;
        if (!session || session.pointerId !== event.pointerId) return undefined;
        event.preventDefault();
        event.stopPropagation();
        return resizeAppDialogBounds(
            session.bounds,
            event.clientX - session.x,
            event.clientY - session.y,
            session.corner,
            limits
        );
    }
    finish(event?: PointerEvent): boolean {
        const session = this.session;
        if (!session || (event && event.pointerId !== session.pointerId)) return false;
        this.session = undefined;
        if (session.handle.hasPointerCapture(session.pointerId))
            session.handle.releasePointerCapture(session.pointerId);
        document.body.style.cursor = session.cursor;
        document.body.style.userSelect = session.userSelect;
        return true;
    }
}
