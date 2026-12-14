import {DrawingDocumentsService} from './drawing/drawing-documents.service';
import { DiagnosticsState } from "./diagnostics/diagnostics.state";
import { HttpClient } from "@angular/common/http";
import {
    AfterViewInit,
    Component,
    OnDestroy,
    ViewContainerRef,
    ViewChild
} from '@angular/core';
import { Title } from "@angular/platform-browser";
import { AppActionRegistry } from "./action/action-registry.service";
import { DebugWindow, ErdblickDebugApi } from "./app-debugapi.adapter";
import { AppConfigService } from "./config/appconfig.service";
import type { DistributionVersion } from "./diagnostics/version.model";
import { DiagnosticsFacadeService } from "./diagnostics/diagnostics-facade.service";
import { environment } from "./environments/environment";
import {
    CACHE_RESET_DIALOG_LAYOUT_ID,
    DIAGNOSTICS_EXPORT_DIALOG_LAYOUT_ID,
    DIAGNOSTICS_LOG_DIALOG_LAYOUT_ID,
    DIAGNOSTICS_PERFORMANCE_DIALOG_LAYOUT_ID,
    FEATURE_SEARCH_EXPORT_DIALOG_LAYOUT_ID
} from "./layout/layout.model";
import { LayoutService } from "./layout/layout.service";
import { DialogStackService } from "./layout/dialog-stack.service";
import { MapDataService } from "./mapdata/mapdata.service";
import { MapTileStreamService } from "./mapdata/map-tile-stream.service";
import {
    TileSubsetLayerRenderService
} from "./mapview/deck/tile-subset-layer-render.service";
import { InfoMessageService } from "./diagnostics/info.service";
import { AppAlertService } from "./alert/app-alert.service";
import { InfoMessageActions, InfoMessageRef } from "./diagnostics/info-message.model";
import { GPU_BUFFER_RENDERING_ACTION } from "./mapview/gpu-buffer-notice.model";
import type { PreferencesComponent } from "./preferences/preferences.component";
import { KeyboardService } from "./keyboard/keyboard.service";
import { AppStateService } from "./appstate/appstate.service";
import { MapStyleService } from "./mapstyle/mapstyle.service";

// Redeclare window with extended interface
declare let window: DebugWindow;

@Component({
    selector: 'app-root',
    template: `
        <dockable-layout></dockable-layout>
        @if (!environment.visualizationOnly) {
            <editor-workspace/>
            <drawing-workspace/>
            <map-panel (generalPreferencesRequested)="preferences.openTab('general')"></map-panel>
            @if (layout.isDialogOpen(cacheResetDialogLayoutId)) {
                <cache-reset-dialog></cache-reset-dialog>
            }
            @if (layout.isDialogOpen(diagnosticsPerformanceDialogLayoutId)) {
                <diagnostics-performance-dialog></diagnostics-performance-dialog>
            }
            @if (layout.isDialogOpen(diagnosticsLogDialogLayoutId)) {
                <diagnostics-log-dialog></diagnostics-log-dialog>
            }
            @if (layout.isDialogOpen(diagnosticsExportDialogLayoutId)) {
                <diagnostics-export-dialog></diagnostics-export-dialog>
            }
            <style-panel></style-panel>
            <inspection-dialogs></inspection-dialogs>
            <feature-search-dialogs></feature-search-dialogs>
            @if (layout.isDialogOpen(featureSearchExportDialogLayoutId)) {
                <feature-search-export-dialog></feature-search-export-dialog>
            }
            <keyboard-dialog></keyboard-dialog>
            <preferences #preferences></preferences>
            <coordinates-legal-terms-dialog></coordinates-legal-terms-dialog>
            <location-terms-dialog></location-terms-dialog>
            <survey></survey>
            <info-message [actions]="notificationActions" />
        }
        <legal-dialog></legal-dialog>
        <about-dialog></about-dialog>
        <router-outlet></router-outlet>
    `,
    standalone: false
})
/**
 * Root application component.
 *
 * Besides rendering the top-level dialogs and panels, it wires up global
 * behaviors such as dialog stacking, drag-selection suppression, debug helpers,
 * and startup version loading.
 */
export class AppComponent implements AfterViewInit, OnDestroy {
    protected readonly cacheResetDialogLayoutId = CACHE_RESET_DIALOG_LAYOUT_ID;
    protected readonly diagnosticsPerformanceDialogLayoutId = DIAGNOSTICS_PERFORMANCE_DIALOG_LAYOUT_ID;
    protected readonly diagnosticsLogDialogLayoutId = DIAGNOSTICS_LOG_DIALOG_LAYOUT_ID;
    protected readonly diagnosticsExportDialogLayoutId = DIAGNOSTICS_EXPORT_DIALOG_LAYOUT_ID;
    protected readonly featureSearchExportDialogLayoutId = FEATURE_SEARCH_EXPORT_DIALOG_LAYOUT_ID;

    @ViewChild('preferences') private preferences?: Pick<PreferencesComponent, 'openTab'>;
    protected get notificationActions(): InfoMessageActions { return {
        ...this.drawingDocuments.messageActions,
        [GPU_BUFFER_RENDERING_ACTION]: () => {
            if (!this.preferences) throw new Error('Rendering preferences are unavailable.');
            this.preferences.openTab("rendering");
        }
    }; }
    private readonly configurationNotices: InfoMessageRef[] = [];
    private readonly releaseAlertContainer: () => void;
    private destroyed = false;

    title: string = "erdblick";
    private readonly presentationEmbed =
        new URLSearchParams(window.location.search).get("embed") === "presentation";
    private detachDialogFocusListener?: () => void;
    private detachDialogDragStartListener?: () => void;
    private detachDialogDragEndListener?: () => void;
    private dialogDragActive = false;

    /**
     * Install application-wide dialog behavior, diagnostics and debug access on
     * the root component; domain startup remains in the app initializer.
     */
    constructor(private readonly drawingDocuments: DrawingDocumentsService, public stateService: AppStateService,
        private httpClient: HttpClient,
        private mapInfo: MapDataService,
        private tileStream: MapTileStreamService,
        private subsetRenderer: TileSubsetLayerRenderService,
        private styleService: MapStyleService,
        private keyboardService: KeyboardService,
        private viewContainerRef: ViewContainerRef,
        protected readonly infoMessageService: InfoMessageService,
        private readonly alerts: AppAlertService,
        private dialogStack: DialogStackService,
        private configService: AppConfigService,
        private readonly diagnosticsState: DiagnosticsState,
        private diagnostics: DiagnosticsFacadeService,
        private titleService: Title,
        public readonly layout: LayoutService,
        private readonly actions: AppActionRegistry) {
        // Register a default container for alert dialogs
        this.releaseAlertContainer = this.alerts.registerDefaultContainer(this.viewContainerRef);
        this.titleService.setTitle(this.capitalizeTitle(this.title));
        this.bindDialogFocusStacking();
        this.bindDialogDragSelectionGuard();
        window.ebDebug = new ErdblickDebugApi(
            this.tileStream,
            this.subsetRenderer,
            this.stateService,
            this.mapInfo.viewSettings,
            this.actions
        );

        this.loadDistributionVersions();

        this.keyboardService.registerShortcut("Ctrl+x", this.openStatistics.bind(this), true);
    }

    /** Presents configuration-editing notices after the global toast host has subscribed. */
    ngAfterViewInit() {
        if (this.presentationEmbed) {
            return;
        }
        queueMicrotask(() => {
            if (this.destroyed) return;
            const serverConfig = this.configService.snapshot.serverConfig;
            if (serverConfig.styleEditingEnabled) {
                const directory = serverConfig.styleEditingDirectory;
                this.configurationNotices.push(this.infoMessageService.showWarning(directory
                    ? `Saving a style will overwrite YAML files below ${directory}.`
                    : "Saving a style will overwrite mapviewer source files.", {
                    summary: 'Source Style Editing Enabled', scope: 'source-style-editing', life: 'sticky'
                }));
            }
            if (serverConfig.mapPresets.write) {
                this.configurationNotices.push(this.infoMessageService.showWarning(
                    'Changes to map presets are saved to the server configuration.', {
                        summary: 'Server Map Preset Editing Enabled', scope: 'map-preset-editing', life: 'sticky'
                    }));
            }
        });
    }

    /** Removes global dialog listeners installed during startup. */
    ngOnDestroy() {
        this.destroyed = true;
        this.releaseAlertContainer();
        for (const notice of this.configurationNotices) notice.dismiss();
        this.detachDialogFocusListener?.();
        this.detachDialogDragStartListener?.();
        this.detachDialogDragEndListener?.();
    }

    /** Keeps mouse and keyboard activation in the same dialog/omnibar stacking order. */
    private bindDialogFocusStacking() {
        const handler = (event: Event) => {
            const target = event.target as HTMLElement | null;
            if (!target) {
                return;
            }
            const dialogElement = target.closest('.p-dialog') as HTMLElement | null;
            if (dialogElement) {
                if (dialogElement.closest('.omnibar-menu-dialog')) {
                    const mainBar = document.querySelector('.main-bar') as HTMLElement | null;
                    if (mainBar) {
                        this.dialogStack.bringToFront(mainBar);
                    }
                    const wrapper = dialogElement.closest('.omnibar-wrapper') as HTMLElement | null;
                    this.dialogStack.bringToFront(wrapper ?? dialogElement);
                    return;
                }
                this.dialogStack.bringToFront(dialogElement);
                return;
            }

            const mainBar = target.closest('.main-bar') as HTMLElement | null;
            const omnibarWrapper = target.closest('.omnibar-wrapper') as HTMLElement | null;
            // PrimeNG restores focus to the hamburger after a mobile command. Promoting
            // the entire menubar here would put its tray above the dialog just opened.
            if (mainBar && !(event.type === 'focusin' && target.closest('.p-menubar-button[aria-expanded="false"]'))) {
                this.dialogStack.bringToFront(mainBar);
            }
            if (omnibarWrapper) {
                this.dialogStack.bringToFront(omnibarWrapper);
            }
        };
        document.addEventListener('mousedown', handler, true);
        document.addEventListener('focusin', handler, true);
        this.detachDialogFocusListener = () => {
            document.removeEventListener('mousedown', handler, true);
            document.removeEventListener('focusin', handler, true);
        };
    }

    /** Loads optional distribution-version metadata from the config-driven extension module. */
    private loadDistributionVersions() {
        const distribVersions = this.configService.getExtensionModuleId("distribVersions");
        if (!distribVersions) {
            this.getBasicVersion();
            return;
        }

        const distribVersionsPath = `/static-config/${distribVersions}.js`;
        import(/* @vite-ignore */ distribVersionsPath)
            .then((plugin) => plugin.default() as Array<DistributionVersion>)
            .then((versions: Array<DistributionVersion>) => {
                this.diagnosticsState.setRuntimeVersions({ distributionVersions: versions, erdblickVersion: "" });
                if (versions[0]?.name.trim()) {
                    this.titleService.setTitle(this.capitalizeTitle(versions[0].name.trim()));
                } else {
                    this.titleService.setTitle(this.capitalizeTitle(this.title));
                }
            })
            .catch((error) => {
                console.error(error);
                this.getBasicVersion();
            });
    }

    /** Prevents accidental text selection while PrimeNG dialogs are dragged or resized. */
    private bindDialogDragSelectionGuard() {
        const handlePointerDown = (event: PointerEvent) => {
            if (event.button !== 0) {
                return;
            }
            const target = event.target as HTMLElement | null;
            if (!target) {
                return;
            }
            const header = target.closest('.p-dialog-header') as HTMLElement | null;
            const resizeHandle = target.closest('.p-resizable-handle') as HTMLElement | null;
            if (!header && !resizeHandle) {
                return;
            }
            const dialog = (header ?? resizeHandle)?.closest('.p-dialog') as HTMLElement | null;
            if (!dialog) {
                return;
            }
            this.setDialogDragSelection(true);
        };

        const handlePointerEnd = () => {
            this.setDialogDragSelection(false);
        };

        document.addEventListener('pointerdown', handlePointerDown, true);
        window.addEventListener('pointerup', handlePointerEnd, true);
        window.addEventListener('pointercancel', handlePointerEnd, true);
        window.addEventListener('blur', handlePointerEnd);

        this.detachDialogDragStartListener = () => {
            document.removeEventListener('pointerdown', handlePointerDown, true);
        };
        this.detachDialogDragEndListener = () => {
            window.removeEventListener('pointerup', handlePointerEnd, true);
            window.removeEventListener('pointercancel', handlePointerEnd, true);
            window.removeEventListener('blur', handlePointerEnd);
        };
    }

    /** Applies or clears the global CSS state used while a dialog drag is active. */
    private setDialogDragSelection(active: boolean) {
        if (this.dialogDragActive === active) {
            return;
        }
        this.dialogDragActive = active;
        if (active) {
            document.body?.classList.add('dialog-dragging');
            window.getSelection()?.removeAllRanges();
            return;
        }
        document.body?.classList.remove('dialog-dragging');
    }

    /** Loads the bundled fallback version string when distribution metadata is unavailable. */
    getBasicVersion() {
        this.httpClient.get('./bundle/VERSION', { responseType: 'text' }).subscribe(
            data => {
                this.diagnosticsState.setRuntimeVersions({ distributionVersions: [], erdblickVersion: `${this.title} ${data.toString()}` });
                this.titleService.setTitle(this.capitalizeTitle(this.title));
            });
    }

    /** Capitalizes the application title for use in the browser tab. */
    private capitalizeTitle(title: string) {
        return `${title.charAt(0).toUpperCase()}${title.slice(1)}`;
    }

    /** Opens the diagnostics performance dialog from the global keyboard shortcut. */
    private openStatistics() {
        this.diagnostics.openPerformanceDialog();
    }

    protected readonly environment = environment;
}
