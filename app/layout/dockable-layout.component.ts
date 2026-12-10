import {EditorWorkspaceService} from "../editor/editor-workspace.service";
import {
    AfterViewInit,
    ChangeDetectorRef,
    Component,
    DoCheck,
    ElementRef,
    OnDestroy,
    Renderer2,
    ViewChild
} from '@angular/core';
import { Observable, Subscription } from "rxjs";
import { UiAutomationService } from "../action/ui-automation.service";
import { AppStateService } from "../appstate/appstate.service";
import { CoordinatesPolicyService } from "../coordinates/coordinates-policy.service";
import { environment } from "../environments/environment";
import { InspectionState } from "../inspection/inspection.state";
import { LegalInfoService } from "../mapdata/legalinfo.service";
import { MAP_VIEW_LAYOUT_RESIZE_PREPARE_EVENT } from "../mapview/render-view.model";
import type { FeatureSearchSession } from "../search/search-session.model";
import { SearchService } from "../search/search.service";
import { DockedPanelDragController, DockedPanelDragOffset } from "./docked-panel-drag.controller";
import { INSPECTION_DOCK_TAB_ID, LEGAL_INFO_DIALOG_LAYOUT_ID, SEARCH_DOCK_TAB_ID, EDITORS_DOCK_TAB_ID } from "./layout.model";
import { LayoutService } from "./layout.service";

@Component({
    selector: 'dockable-layout',
    template: `
        <div class="main-layout">
            <div #viewerLayout class="viewer-layout" [ngClass]="{'open': !layout.state.isDockOpen, 'collapsed': layout.state.isDockOpen}">
                <mapview-container></mapview-container>
                @if (!environment.visualizationOnly) {
                    <main-bar></main-bar>
                    <coordinates-panel [coordinatesVisible]="coordinatesPolicy.effectiveEnabled"></coordinates-panel>
                    @if (copyright$ | async; as copyright) {
                        <button type="button" class="map-attribution" data-testid="map-attribution"
                                [title]="copyright" aria-label="Copyright and legal information"
                                (click)="layout.openDialog(legalInfoDialogId)">{{ copyright }}</button>
                    }
                    <div class="dock-toggle" data-testid="dock-toggle" (click)="toggleDock()">
                        @if (layout.state.isDockOpen) {
                            <span class="material-symbols-outlined" pTooltip="Collapse dock">
                                chevron_forward
                            </span>
                        } @else {
                            <span class="material-symbols-outlined" pTooltip="Open dock">
                                chevron_backward
                            </span>
                        }
                    </div>
                }
            </div>
            @if (!environment.visualizationOnly) {
                <div #dock class="collapsible-dock" data-testid="inspection-dock" [style.width.px]="layout.state.dockWidthState.getValue()"
                     [ngClass]="{'collapsed': !this.layout.state.isDockOpen, 'open': layout.state.isDockOpen}">
                    @if (layout.state.isDockOpen) {
                        <div class="resize-handle" (pointerdown)="onResizeStart($event)"></div>
                    }
                    <div class="drop-hint"></div>
                    @if (hasVisibleDockTabs()) {
                        <p-tabs class="app-dock-tabs"
                                [value]="layout.state.dockActiveTab"
                                (valueChange)="onDockTabChange($event)"
                                scrollable>
                            <p-tablist>
                                @if (hasDockedInspections()) {
                                    <p-tab [value]="inspectionDockTabId">
                                        <span>Inspection</span>
                                        <p-badge [value]="dockedInspectionCount()"/>
                                    </p-tab>
                                }
                                @if (isFeatureSearchDocked()) {
                                    <p-tab [value]="searchDockTabId">
                                        <span>Search</span>
                                        <p-badge [value]="dockedFeatureSearchCount()"/>
                                    </p-tab>
                                }
                                @if (editors.docked().length) {
                                    <p-tab [value]="editorsDockTabId" data-testid="editors-dock-tab"><span>Editors</span><p-badge [value]="editors.docked().length"/></p-tab>
                                }
                            </p-tablist>
                            <p-button class="dock-tabbar-close-button"
                                      icon="pi pi-times"
                                      severity="secondary"
                                      ariaLabel="Close dock"
                                      pTooltip="Close dock"
                                      tooltipPosition="bottom"
                                      (click)="closeDock()"
                                      (mousedown)="$event.stopPropagation()"/>
                            <p-tabpanels>
                                @if (hasDockedInspections()) {
                                    <p-tabpanel [value]="inspectionDockTabId">
                                        <inspection-container [ngClass]="{'hidden': !layout.state.isDockOpen}"></inspection-container>
                                    </p-tabpanel>
                                }
                                @if (isFeatureSearchDocked()) {
                                    <p-tabpanel [value]="searchDockTabId">
                                        <div class="feature-search-dock-container"
                                             [ngClass]="{
                                                 'reordering': searchDockDrag.state.isReordering,
                                                 'single-panel': dockedFeatureSearchCount() === 1,
                                                 'multi-panel': dockedFeatureSearchCount() > 1
                                            }">
                                            @for (session of dockedFeatureSearchSessions(); track session.id) {
                                                <feature-search [searchId]="session.id"
                                                                [dockedPanelCount]="dockedFeatureSearchCount()"
                                                                [ngClass]="{'dragging': searchDockDrag.state.draggedId === session.id,
                                                                            'drop-before': searchDockDrag.state.dropBeforeId === session.id,
                                                                            'drop-after': searchDockDrag.state.dropAfterId === session.id}"
                                                                [attr.data-surface-id]="session.id"
                                                                (panelDragRequest)="onFeatureSearchPanelDragRequest($event)"></feature-search>
                                            }
                                        </div>
                                    </p-tabpanel>
                                }
                                @if (editors.docked().length) { <p-tabpanel [value]="editorsDockTabId"><editor-dock/></p-tabpanel> }
                            </p-tabpanels>
                        </p-tabs>
                    } @else {
                        <div class="dock-empty">
                            <p-button class="close-dock-button" icon="pi pi-times" severity="secondary" (click)="closeDock()"
                                      (mousedown)="$event.stopPropagation()"/>
                            <span class="material-symbols-outlined dock-empty-icon" aria-hidden="true">subtitles_off</span>
                            <div class="dock-empty-title">No docked panels</div>
                            <div class="dock-empty-text">
                                Select a feature, or drag a floating dockable dialogue here.
                            </div>
                        </div>
                    }
                </div>
            }
        </div>
    `,
    standalone: false
})
/**
 * Top-level viewer layout that manages the right-hand inspection dock.
 *
 * It owns dock open/close state, user-resizing of the dock, and the temporary
 * pause events used to suppress layout-sensitive work during dock transitions.
 */
export class DockableLayoutComponent implements AfterViewInit, DoCheck, OnDestroy {
    private static readonly DOCK_RESIZE_PAUSE_START_EVENT = "erdblick-dock-resize-start";
    private static readonly DOCK_RESIZE_PAUSE_END_EVENT = "erdblick-dock-resize-end";

    @ViewChild('dock') private dockRef?: ElementRef<HTMLDivElement>;
    private viewerLayoutRef?:ElementRef<HTMLDivElement>;
    private mapAreaObserver?:ResizeObserver;
    /** Publish only the live map rectangle; the dock is its separate layout sibling. */
    @ViewChild('viewerLayout') private set viewerLayout(value:ElementRef<HTMLDivElement>|undefined) {
        this.mapAreaObserver?.disconnect();this.viewerLayoutRef=value;
        this.layout.mapAreaBounds=value?()=>value.nativeElement.getBoundingClientRect():undefined;
        if(value){this.mapAreaObserver=new ResizeObserver(()=>this.layout.mapAreaChanged.next());this.mapAreaObserver.observe(value.nativeElement);}
        this.layout.mapAreaChanged.next();
    }
    private detachMove?: () => void;
    private detachUp?: () => void;
    private detachCancel?: () => void;
    private dockRight = 0;
    private dragging = false;
    private dockPauseEndRafFirst?: number;
    private dockPauseEndRafSecond?: number;
    private dockResizePauseActive = false;
    private dockOpenSubscription: Subscription;
    private readonly editorSubscription: Subscription;
    protected readonly editorsDockTabId = EDITORS_DOCK_TAB_ID;
    private readonly searchSessionsSubscription: Subscription;
    private observedDockOpen: boolean;
    private unregisterResizeTarget?: () => void;
    protected readonly searchDockDrag: DockedPanelDragController<string>;
    protected readonly copyright$: Observable<string>;
    protected readonly legalInfoDialogId = LEGAL_INFO_DIALOG_LAYOUT_ID;

    /**
     * Bind dock visibility and search drag/reorder behavior to layout state,
     * coordinating renderer resize pauses around changes to available map width.
     */
    constructor(public stateService: AppStateService,
        public coordinatesPolicy: CoordinatesPolicyService,
        private renderer: Renderer2,
        private featureSearchService: SearchService,
        private cdr: ChangeDetectorRef,
        private viewerUi: UiAutomationService,
        legalInfo: LegalInfoService,
        public readonly layout: LayoutService,
        public readonly inspectionState: InspectionState,
        public readonly editors: EditorWorkspaceService) {
        // Let available space shorten the visible text; the tooltip and linked
        // dialog retain the full map-data and background-imagery notices.
        this.copyright$ = legalInfo.attribution$;
        this.editorSubscription = editors.changed.subscribe(() => this.cdr.markForCheck());
        this.searchSessionsSubscription = this.featureSearchService.sessionsChanged.subscribe(() => this.cdr.markForCheck());
        this.observedDockOpen = this.layout.state.isDockOpen;
        // Synchronous rendering can create the inspection host. Wait until all
        // state subscribers have projected the selection into runtime panels.
        this.dockOpenSubscription = this.stateService.observe(() => this.layout.state.isDockOpen).subscribe(nextDockOpen => {
            if (nextDockOpen === this.observedDockOpen) {
                return;
            }
            this.observedDockOpen = nextDockOpen;
            const viewerLayout = this.viewerLayoutRef?.nativeElement;
            if (!viewerLayout) {
                return;
            }

            this.dispatchDockResizePauseStart();
            const viewerWidth = viewerLayout.getBoundingClientRect().width;
            this.cdr.detectChanges();
            const targetViewerWidth = viewerLayout.getBoundingClientRect().width;

            if (!Number.isFinite(viewerWidth) || !Number.isFinite(targetViewerWidth) || viewerWidth <= 0
                || Math.abs(targetViewerWidth - viewerWidth) < 0.5) {
                this.scheduleDockResizePauseEnd();
                return;
            }

            window.dispatchEvent(new Event(MAP_VIEW_LAYOUT_RESIZE_PREPARE_EVENT));
            this.scheduleDockResizePauseEnd();
        });
        this.searchDockDrag = new DockedPanelDragController<string>({
            renderer: this.renderer,
            baseFontSize: () => this.layout.baseFontSize,
            container: () => this.dockRef?.nativeElement.querySelector('.feature-search-dock-container') ?? null,
            itemSelector: 'feature-search',
            readId: element => element.dataset['surfaceId'],
            previewClass: 'app-dock-drag-preview',
            previewHeaderClass: 'app-dock-drag-preview-header',
            previewFillClass: 'app-dock-drag-preview-fill',
            applyReorder: nextDisplayOrder => {
                const layoutOrder = nextDisplayOrder.map(id => SearchService.layoutIdForSearch(id));
                this.layout.reorderDockedSurfaces(SEARCH_DOCK_TAB_ID, layoutOrder);
            },
            undock: (searchId, event, offset) => this.undockSearchAt(searchId, event, offset)
        });
    }

    protected readonly environment = environment;
    protected readonly inspectionDockTabId = INSPECTION_DOCK_TAB_ID;
    protected readonly searchDockTabId = SEARCH_DOCK_TAB_ID;

    /** Registers the live dock; only an open, idle dock accepts an explicit width. */
    ngAfterViewInit(): void {
        const dock = this.dockRef?.nativeElement;
        if (!dock) return;
        const savedWidth = this.layout.state.dockWidthState.getValue();
        if (savedWidth !== null) this.setDockWidth(savedWidth);
        this.unregisterResizeTarget = this.viewerUi.registerResizeTarget(dock, {
            describe: () => ({ kind: "dock", dimensions: this.layout.state.isDockOpen ? ["widthPx"] : [], busy: this.dragging }),
            resize: size => {
                if ("panelSizes" in size || size.widthPx === undefined) return;
                this.dispatchDockResizePauseStart();
                this.setDockWidth(size.widthPx);
                this.layout.state.dockWidthState.next(dock.getBoundingClientRect().width);
                window.dispatchEvent(new Event(MAP_VIEW_LAYOUT_RESIZE_PREPARE_EVENT));
                this.scheduleDockResizePauseEnd();
            }
        });
    }

    /** Toggles dock visibility; the dock-open subscription performs the resize preparation. */
    protected toggleDock() {
        this.layout.state.isDockOpen = !this.layout.state.isDockOpen;
    }

    protected dockedInspectionCount(): number {
        return this.inspectionState.selection.filter(panel => !panel.undocked).length;
    }

    protected hasDockedInspections(): boolean {
        return this.dockedInspectionCount() > 0;
    }

    protected isFeatureSearchDocked(): boolean {
        return this.dockedFeatureSearchCount() > 0;
    }

    protected dockedFeatureSearchCount(): number {
        return this.dockedFeatureSearchSessions().length;
    }

    protected dockedFeatureSearchSessions() {
        return this.featureSearchService.getDockedSessions();
    }

    protected hasVisibleDockTabs(): boolean {
        return this.visibleDockTabs().length > 0;
    }

    protected onDockTabChange(value: string | number | undefined): void {
        const nextTab = value?.toString();
        if (!nextTab || !this.visibleDockTabs().includes(nextTab)) {
            return;
        }
        this.layout.state.dockActiveTab = nextTab;
    }

    /** Keeps the selected tab aligned with tabs that are currently visible. */
    ngDoCheck(): void {
        this.layout.setDockTabCount(INSPECTION_DOCK_TAB_ID, this.dockedInspectionCount());
        const tabs = this.visibleDockTabs();
        if (tabs.length === 0 || tabs.includes(this.layout.state.dockActiveTab)) {
            return;
        }
        this.layout.state.dockActiveTab = tabs[0];
    }

    /** Clears listeners and ensures the resize-pause state is reset on teardown. */
    ngOnDestroy(): void {
        this.mapAreaObserver?.disconnect();this.layout.mapAreaBounds=undefined;
        this.unregisterResizeTarget?.();
        this.detachMove?.();
        this.detachUp?.();
        this.detachCancel?.();
        this.dockOpenSubscription.unsubscribe();
        this.searchSessionsSubscription.unsubscribe();
        this.editorSubscription.unsubscribe();
        this.searchDockDrag.destroy();
        this.clearScheduledDockResizePauseEnd();
        this.dispatchDockResizePauseEnd();
    }

    /** Closes the right-hand dock without changing any surface dock state. */
    protected closeDock() {
        if (!this.layout.state.isDockOpen) {
            return;
        }
        this.layout.state.isDockOpen = false;
    }

    /** Starts drag tracking for a docked Feature Search panel. */
    protected onFeatureSearchPanelDragRequest(payload: { session: FeatureSearchSession, event: PointerEvent }): void {
        this.searchDockDrag.start(payload.session.id, payload.event);
    }

    /**
     * Position the floating search panel at the original grab offset before changing
     * its dock state, so the newly mounted dialog opens under the same pointer.
     */
    private undockSearchAt(searchId: string, event: PointerEvent, offset: DockedPanelDragOffset): void {
        const session = this.featureSearchService.getSession(searchId);
        if (!session) {
            return;
        }
        this.layout.setDialogPosition(session.layoutId, {
            left: Math.max(0, Math.round(event.clientX - offset.x)),
            top: Math.max(0, Math.round(event.clientY - offset.y))
        });
        this.featureSearchService.setSessionDocked(searchId, false);
    }

    /** Starts a manual dock resize interaction from the resize handle. */
    onResizeStart(ev: PointerEvent) {
        if (!this.layout.state.isDockOpen || !this.dockRef) {
            return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        const el = this.dockRef.nativeElement;
        const rect = el.getBoundingClientRect();
        this.dockRight = rect.right;
        this.dragging = true;
        this.dispatchDockResizePauseStart();
        // Improve UX while dragging
        document.body.style.cursor = 'col-resize';
        (document.body.style as any)['userSelect'] = 'none';
        // Listen on window to capture outside the element
        this.detachMove = this.renderer.listen('window', 'pointermove', (e: PointerEvent) => this.onPointerMove(e));
        this.detachUp = this.renderer.listen('window', 'pointerup', () => this.onPointerUp());
        this.detachCancel = this.renderer.listen('window', 'pointercancel', () => this.onPointerUp());
    }

    /** Updates the dock width while the pointer-driven resize interaction is active. */
    private onPointerMove(ev: PointerEvent) {
        if (!this.dragging || !this.dockRef) return;
        // Compute new width from left edge drag: width = rightEdge - pointerX
        const newWidth = Math.max(0, this.dockRight - ev.clientX);
        this.setDockWidth(newWidth);
    }

    /** Keeps a usable strip of map visible for both pointer and explicit dock resizing. */
    private setDockWidth(width: number): void {
        if (this.dockRef) this.dockRef.nativeElement.style.width = `${Math.max(0, Math.min(width, window.innerWidth - Math.min(160, window.innerWidth / 2)))}px`;
    }

    /** Finishes the dock resize interaction and restores global pointer styles. */
    private onPointerUp() {
        if (!this.dragging) return;
        this.dragging = false;
        if (this.dockRef) this.layout.state.dockWidthState.next(this.dockRef.nativeElement.getBoundingClientRect().width);
        // Cleanup listeners and body styles
        this.detachMove?.();
        this.detachUp?.();
        this.detachCancel?.();
        this.detachMove = undefined;
        this.detachUp = undefined;
        this.detachCancel = undefined;
        this.dispatchDockResizePauseEnd();
        document.body.style.cursor = '';
        (document.body.style as any)['userSelect'] = '';
    }

    /** Emits the global start event used to pause dock-sensitive work. */
    private dispatchDockResizePauseStart() {
        if (this.dockResizePauseActive) {
            return;
        }
        this.dockResizePauseActive = true;
        window.dispatchEvent(new Event(DockableLayoutComponent.DOCK_RESIZE_PAUSE_START_EVENT));
    }

    /** Emits the global end event used to resume dock-sensitive work. */
    private dispatchDockResizePauseEnd() {
        if (!this.dockResizePauseActive) {
            return;
        }
        this.dockResizePauseActive = false;
        window.dispatchEvent(new Event(DockableLayoutComponent.DOCK_RESIZE_PAUSE_END_EVENT));
    }

    /** Defers the dock-resize pause end until layout has settled across two RAFs. */
    private scheduleDockResizePauseEnd() {
        this.clearScheduledDockResizePauseEnd();
        this.dockPauseEndRafFirst = window.requestAnimationFrame(() => {
            this.dockPauseEndRafFirst = undefined;
            this.dockPauseEndRafSecond = window.requestAnimationFrame(() => {
                this.dockPauseEndRafSecond = undefined;
                this.dispatchDockResizePauseEnd();
            });
        });
    }

    /** Cancels any queued pause-end callbacks. */
    private clearScheduledDockResizePauseEnd() {
        if (this.dockPauseEndRafFirst !== undefined) {
            window.cancelAnimationFrame(this.dockPauseEndRafFirst);
            this.dockPauseEndRafFirst = undefined;
        }
        if (this.dockPauseEndRafSecond !== undefined) {
            window.cancelAnimationFrame(this.dockPauseEndRafSecond);
            this.dockPauseEndRafSecond = undefined;
        }
    }

    /** List tabs that currently have docked content, preserving inspection-before-search order. */
    private visibleDockTabs(): string[] {
        const tabs: string[] = [];
        if (this.dockedInspectionCount() > 0) {
            tabs.push(INSPECTION_DOCK_TAB_ID);
        }
        if (this.isFeatureSearchDocked()) {
            tabs.push(SEARCH_DOCK_TAB_ID);
        }
        if (this.editors.docked().length) tabs.push(EDITORS_DOCK_TAB_ID);
        return tabs;
    }
}
