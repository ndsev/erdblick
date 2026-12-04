import { DiagnosticsLogService } from "./diagnostics/diagnostics-log.service";
import {DrawingTrayComponent} from './drawing/drawing-tray.component';
import {DrawingQuickComponent} from './drawing/drawing-quick.component';
import {DrawingValueComponent} from './drawing/drawing-value.component';
import {DrawingEditorComponent} from "./drawing/drawing-editor.component";
import {DrawingToolbarComponent} from './drawing/drawing-toolbar.component';
import {DrawingHelpersComponent} from './drawing/drawing-helpers.component';
import {DrawingControlRowsComponent} from './drawing/drawing-control-rows.component';
import {DrawingCoordinateFieldsComponent} from './drawing/drawing-coordinate-fields.component';
import {DrawingLabelFieldComponent} from './drawing/drawing-label-field.component';
import {DrawingWorkspaceComponent} from "./drawing/drawing-workspace.component";
import {EditorWorkspaceComponent} from "./editor/editor-workspace.component";
import {EditorSurfaceComponent} from "./editor/editor-surface.component";
import {EditorDockComponent} from "./editor/editor-dock.component";
import {EditorContentOutletDirective} from "./editor/editor-content-outlet.directive";
import {StyleEditorDocumentComponent} from "./mapstyle/style-editor-document.component";
import {MapPresetEditorComponent} from "./mapstyle/map-preset-editor.component";
import {environment} from "./environments/environment";
import { provideHttpClient, withFetch } from "@angular/common/http";
import { inject, Injector, NgModule, provideAppInitializer } from "@angular/core";
import { FormsModule, ReactiveFormsModule } from "@angular/forms";
import { BrowserModule } from '@angular/platform-browser';
import { BrowserAnimationsModule } from "@angular/platform-browser/animations";
import { provideAnimationsAsync } from "@angular/platform-browser/animations/async";
import { definePreset } from '@primeng/themes';
import Aura from "@primeng/themes/aura";
import { AccordionModule } from "primeng/accordion";
import { AnimateOnScroll } from "primeng/animateonscroll";
import { ConfirmationService } from "primeng/api";
import { AutoCompleteModule } from 'primeng/autocomplete';
import { BadgeModule } from "primeng/badge";
import { BreadcrumbModule } from "primeng/breadcrumb";
import { ButtonModule } from "primeng/button";
import { ButtonGroupModule } from "primeng/buttongroup";
import { CardModule } from "primeng/card";
import { CheckboxModule } from "primeng/checkbox";
import { ChipModule } from "primeng/chip";
import { ColorPickerModule } from "primeng/colorpicker";
import { providePrimeNG } from "primeng/config";
import { ConfirmPopupModule } from "primeng/confirmpopup";
import { ContextMenuModule } from "primeng/contextmenu";
import { DialogModule } from "primeng/dialog";
import { DividerModule } from "primeng/divider";
import { DialogService, DynamicDialogModule } from "primeng/dynamicdialog";
import { FieldsetModule } from "primeng/fieldset";
import { FileUploadModule } from "primeng/fileupload";
import { FloatLabelModule } from "primeng/floatlabel";
import { IconFieldModule } from 'primeng/iconfield';
import { IftaLabelModule } from "primeng/iftalabel";
import { InputIconModule } from 'primeng/inputicon';
import { InputNumberModule } from "primeng/inputnumber";
import { InputTextModule } from "primeng/inputtext";
import { ListboxModule } from "primeng/listbox";
import { MenuModule } from "primeng/menu";
import { Menubar } from "primeng/menubar";
import { MessageModule } from "primeng/message";
import { MeterGroupModule } from "primeng/metergroup";
import { MultiSelectModule } from "primeng/multiselect";
import { PanelMenuModule } from "primeng/panelmenu";
import { PopoverModule } from "primeng/popover";
import { ProgressBarModule } from "primeng/progressbar";
import { ProgressSpinnerModule } from "primeng/progressspinner";
import { RadioButtonModule } from "primeng/radiobutton";
import { Ripple } from "primeng/ripple";
import { ScrollPanelModule } from "primeng/scrollpanel";
import { SelectModule } from 'primeng/select';
import { SelectButtonModule } from 'primeng/selectbutton';
import { SliderModule } from "primeng/slider";
import { Splitter } from "primeng/splitter";
import { TableModule } from "primeng/table";
import { TabsModule } from "primeng/tabs";
import { Tag } from "primeng/tag";
import { Textarea } from "primeng/textarea";
import { InfoMessageComponent } from "./diagnostics/info-message.component";
import { DEFAULT_INFO_MESSAGE_CONFIG, INFO_MESSAGE_CONFIG } from "./diagnostics/info-message.model";
import { ToggleButton } from "primeng/togglebutton";
import { ToggleSwitch } from "primeng/toggleswitch";
import { TooltipModule } from "primeng/tooltip";
import { TreeModule } from "primeng/tree";
import { TreeSelectModule } from "primeng/treeselect";
import { TreeTableModule } from "primeng/treetable";
import { McpActionService } from "./action/mcp-action.service";
import { PresentationStateBridgeService } from "./action/presentation-state-bridge.service";
import { ViewerActionStatusComponent } from "./action/viewer-action-status.component";
import { WebMcpService } from "./action/web-mcp.service";
import { AppConfirmPopupComponent } from "./alert/app-confirm-popup.component";
import { AppRoutingModule } from './app-routing.module';
import { AppComponent } from './app.component';
import { registerApplication } from "./application-registration";
import { AppUrlStateService } from "./appstate/appstate-url.service";
import { AppStateService } from "./appstate/appstate.service";
import { ClipboardService } from "./clipboard/clipboard.service";
import { AboutComponent } from "./config/about.component";
import { AppConfigService } from "./config/appconfig.service";
import { CoordinatesLegalTermsDialogComponent } from "./coordinates/coordinates-legal-terms-dialog.component";
import { CoordinatesPanelComponent } from "./coordinates/coordinates-panel.component";
import { CoordinatesPolicyService } from "./coordinates/coordinates-policy.service";
import { CoordinatesService } from "./coordinates/coordinates.service";
import { DiagnosticsExportDialogComponent } from "./diagnostics/diagnostics-export.component";
import { DiagnosticsFacadeService } from "./diagnostics/diagnostics-facade.service";
import { DiagnosticsIndicatorComponent } from "./diagnostics/diagnostics-indicator.component";
import { DiagnosticsLogDialogComponent } from "./diagnostics/diagnostics-log.component";
import { DiagnosticsPerformanceDialogComponent } from "./diagnostics/diagnostics-perf.component";
import { DiagnosticsProgressComponent } from "./diagnostics/diagnostics-progress.component";
import { InfoMessageService } from "./diagnostics/info.service";
import { EditorComponent } from "./editor/editor.component";
import { EditorService } from "./editor/editor.service";
import { GeolocationService } from "./geolocation/geolocation.service";
import { LocationAttributionComponent } from "./geolocation/location-attribution.component";
import { LocationPolicyService } from "./geolocation/location-policy.service";
import { LocationTermsDialogComponent } from "./geolocation/location-terms-dialog.component";
import { FeaturePanelComponent } from "./inspection/feature-panel.component";
import { HighlightRegion } from "./inspection/highlight-region.pipe";
import { HighlightSearch } from "./inspection/highlight.pipe";
import { InspectionComparisonDialogComponent } from "./inspection/inspection-comparison-dialog.component";
import { InspectionContainerComponent } from "./inspection/inspection-container.component";
import { InspectionPanelDialogComponent } from "./inspection/inspection-dialog.component";
import { InspectionDialogsComponent } from "./inspection/inspection-dialogs.component";
import { InspectionPanelComponent } from "./inspection/inspection-panel.component";
import { InspectionSelectionService } from "./inspection/inspection-selection.service";
import { InspectionTreeComponent } from "./inspection/inspection-tree.component";
import { SourceDataPanelComponent } from "./inspection/sourcedata-panel.component";
import { SourceDataLayerSelectionDialogComponent } from "./inspection/sourcedata-selection-dialog.component";
import { TreeTableFilterPatchDirective } from "./inspection/treetablefilter-patch.directive";
import { initializeLibrary } from "./integrations/wasm.adapter";
import { DrawingDocumentsService } from "./drawing/drawing-documents.service";
import { KeyboardComponent } from "./keyboard/keyboard.component";
import { OnEnterClickDirective } from "./keyboard/keyboard.service";
import { AppDialogComponent } from "./layout/app-dialog.component";
import { McpConfigurationDialogComponent } from "./action/mcp-configuration-dialog.component";
import { MainBarComponent } from "./layout/app-mainbar.component";
import { AppPanelComponent } from "./layout/app-panel.component";
import { AppSurfaceHeaderComponent } from "./layout/app-surface-header.component";
import { DockableLayoutComponent } from "./layout/dockable-layout.component";
import { CacheResetComponent } from "./mapdata/cache-reset.component";
import { DatasourcesComponent } from "./mapdata/datasources.component";
import { LegalInfoDialogComponent } from "./mapdata/legalinfo.component";
import { MapDisplayOptionDirective } from "./mapdata/map-display-option.directive";
import { MapDisplayOptionsComponent } from "./mapdata/map-display-options.component";
import { MapSymbolScaleComponent } from "./mapview/map-symbol-scale.component";
import { MapPanelComponent } from "./mapdata/map-panel.component";
import { MapTileStreamService } from "./mapdata/map-tile-stream.service";
import { MapDataService } from "./mapdata/mapdata.service";
import { MapPresetService } from "./mapstyle/map-preset.service";
import { StyleComponent } from "./mapstyle/mapstyle.component";
import { MapStyleService } from "./mapstyle/mapstyle.service";
import { StyleDocumentEditorComponent } from "./mapstyle/style-document-editor.component";
import { TileSubsetLayerRenderService } from "./mapview/deck/tile-subset-layer-render.service";
import { RightClickMenuService } from "./mapview/rightclickmenu.service";
import { MapViewContainerComponent } from "./mapview/view-container.component";
import { ErdblickViewUIComponent } from "./mapview/view-ui.component";
import { MapViewComponent } from "./mapview/view.component";
import { JumpTargetService } from "./navigation/jump.service";
import { OmnibarComponent } from "./omnibar/omnibar.component";
import { AdvancedPreferencesComponent } from "./preferences/advanced-preferences.component";
import { PreferencesComponent } from "./preferences/preferences.component";
import { FeatureSearchExportDialogComponent } from "./search/feature-search-export-dialog.component";
import { SearchCompletionPopupComponent } from "./search/search-completion-popup.component";
import { SearchDiagnosticsComponent } from "./search/search-diagnostics.component";
import { SearchDialogsComponent } from "./search/search-dialogs.component";
import { SearchResultsComponent } from "./search/search-results.component";
import { SearchScopeComponent } from "./search/search-scope.component";
import { SearchStyleColorComponent } from "./search/search-style-color.component";
import { SearchStyleRuleEditorComponent } from "./search/search-style-rule-editor.component";
import { SearchStyleSaveDialogComponent } from "./search/search-style-save-dialog.component";
import { SearchVisualizationComponent } from "./search/search-visualization.component";
import { SearchComponent } from "./search/search.component";
import { SearchService } from "./search/search.service";
import { SimfilExpressionInputComponent } from "./search/simfil-expression-input.component";
import { SurveyComponent } from "./survey/survey.component";

/** PrimeNG theme preset used across the application. */
export const ErdblickTheme = definePreset(Aura, {
    semantic: {
        primary: {
            50: '{blue.50}',
            100: '{blue.100}',
            200: '{blue.200}',
            300: '{blue.300}',
            400: '{blue.400}',
            500: '{blue.500}',
            600: '{blue.600}',
            700: '{blue.700}',
            800: '{blue.800}',
            900: '{blue.900}',
            950: '{blue.950}'
        }
    }
});

/** Updates the pre-bootstrap global loading spinner shown before Angular starts. */
const updateGlobalSpinner = (message: string) => {
    const messageEl = document.getElementById('global-spinner-message');
    if (messageEl) {
        messageEl.textContent = message;
    }
    const detailsEl = document.getElementById('global-spinner-details');
    if (detailsEl) {
        const line = document.createElement('div');
        line.className = 'spinner-line';
        line.textContent = message;
        detailsEl.appendChild(line);
    }
};

/** App initializer that loads config and then brings up the WASM core, styles, map data, and search state in order. */
export const initializeServices = () => {
    inject(DiagnosticsLogService).initialize();
    registerApplication(inject(Injector));
    const configService = inject(AppConfigService);
    const stateService = inject(AppStateService);
    const styleService = inject(MapStyleService);
    const mapPresetService = inject(MapPresetService);
    const tileStream = inject(MapTileStreamService);
    const inspectionSelection = inject(InspectionSelectionService);
    const coordService = inject(CoordinatesService);
    const coordinatesPolicy = inject(CoordinatesPolicyService);
    const locationPolicy = inject(LocationPolicyService);
    const subsetRenderService = inject(TileSubsetLayerRenderService);
    const presentationBridge = inject(PresentationStateBridgeService);
    const viewerActions = inject(McpActionService);
    const webMcp = inject(WebMcpService);
    const featureSearch = inject(SearchService);
    const diagnostics = inject(DiagnosticsFacadeService);
    inject(GeolocationService);
    const urlState = inject(AppUrlStateService);
    const jumps = inject(JumpTargetService);
    const drawingDocuments = inject(DrawingDocumentsService);

    return (async () => {
        updateGlobalSpinner('Loading app config');
        await configService.load();
        stateService.seedConfigDefaultState(
            configService.snapshot.state,
            configService.snapshot.configStateHash
        );
        updateGlobalSpinner('Initializing core library');
        await initializeLibrary();
        updateGlobalSpinner('Loading render worker');
        await subsetRenderService.preloadWorkerSource();
        // Hydration needs the native codecs and must precede services that consume saved state.
        stateService.initializePersistence();
        coordinatesPolicy.initialize();
        locationPolicy.initialize();
        updateGlobalSpinner('Initializing coordinates');
        coordService.initialize();
        updateGlobalSpinner('Loading styles');
        await styleService.initializeStyles();
        mapPresetService.initialize();
        updateGlobalSpinner('Initializing map data');
        await tileStream.initialize();
        // Large local documents restore in the worker without blocking the viewer shell.
        void drawingDocuments.restore();
        jumps.initialize();
        inspectionSelection.initialize();
        featureSearch.initialize();
        diagnostics.initialize();
        // Expose automation only after its domain owners have initialized.
        presentationBridge.initialize();
        viewerActions.initialize();
        webMcp.initialize();
    })();
}

@NgModule({
    declarations: [
        DrawingQuickComponent, DrawingValueComponent, DrawingTrayComponent,
        DrawingEditorComponent, DrawingWorkspaceComponent, DrawingToolbarComponent, DrawingHelpersComponent, DrawingControlRowsComponent, DrawingCoordinateFieldsComponent, DrawingLabelFieldComponent,
        EditorWorkspaceComponent,
        EditorSurfaceComponent,
        EditorDockComponent,
        EditorContentOutletDirective,
        StyleEditorDocumentComponent,
        MapPresetEditorComponent,

        AppComponent,
        OmnibarComponent,
        MapPanelComponent,
        InspectionPanelComponent,
        FeaturePanelComponent,
        SourceDataPanelComponent,
        PreferencesComponent,
        EditorComponent,
        CoordinatesPanelComponent,
        LocationTermsDialogComponent,
        LocationAttributionComponent,
        SearchComponent,
        SearchDiagnosticsComponent,
        SearchVisualizationComponent,
        SearchScopeComponent,
        SearchResultsComponent,
        SearchStyleColorComponent,
        SearchStyleRuleEditorComponent,
        SearchDialogsComponent,
        FeatureSearchExportDialogComponent,
        DatasourcesComponent,
        OnEnterClickDirective,
        HighlightSearch,
        HighlightRegion,
        TreeTableFilterPatchDirective,
        SourceDataLayerSelectionDialogComponent,
        LegalInfoDialogComponent,
        AboutComponent,
        KeyboardComponent,
        MainBarComponent,
        ErdblickViewUIComponent,
        StyleComponent,
        MapViewContainerComponent,
        MapViewComponent,
        InspectionContainerComponent,
        InspectionTreeComponent,
        DockableLayoutComponent,
        InspectionPanelDialogComponent,
        InspectionDialogsComponent,
        InspectionComparisonDialogComponent,
        SurveyComponent,
        DiagnosticsIndicatorComponent,
        ViewerActionStatusComponent,
        DiagnosticsProgressComponent,
        DiagnosticsPerformanceDialogComponent,
        DiagnosticsLogDialogComponent,
        DiagnosticsExportDialogComponent,
        AdvancedPreferencesComponent,
        CoordinatesLegalTermsDialogComponent
    ],
    bootstrap: [
        AppComponent
    ],
    imports: [
        MapDisplayOptionDirective,
        MapDisplayOptionsComponent,
        MapSymbolScaleComponent,
        StyleDocumentEditorComponent,
        BrowserModule,
        BrowserAnimationsModule,
        AnimateOnScroll,
        AppRoutingModule,
        CacheResetComponent,
        AppDialogComponent,
        McpConfigurationDialogComponent,
        AppPanelComponent,
        AppSurfaceHeaderComponent,
        AppConfirmPopupComponent,
        SearchStyleSaveDialogComponent,
        SearchCompletionPopupComponent,
        SimfilExpressionInputComponent,
        DialogModule,
        DynamicDialogModule,
        FormsModule,
        ScrollPanelModule,
        BadgeModule,
        TreeModule,
        AccordionModule,
        DividerModule,
        TabsModule,
        PanelMenuModule,
        TreeTableModule,
        InfoMessageComponent,
        InputNumberModule,
        FieldsetModule,
        SliderModule,
        FileUploadModule,
        CheckboxModule,
        InputTextModule,
        MenuModule,
        CardModule,
        ColorPickerModule,
        ListboxModule,
        MultiSelectModule,
        TreeSelectModule,
        FloatLabelModule,
        IftaLabelModule,
        MessageModule,
        Textarea,
        ButtonGroupModule,
        BreadcrumbModule,
        TableModule,
        SelectModule,
        AutoCompleteModule,
        ReactiveFormsModule,
        ProgressBarModule,
        MeterGroupModule,
        ButtonModule,
        TooltipModule,
        ProgressSpinnerModule,
        ContextMenuModule,
        ConfirmPopupModule,
        IconFieldModule,
        InputIconModule,
        PopoverModule,
        RadioButtonModule,
        SelectButtonModule,
        ChipModule,
        Splitter,
        ToggleSwitch,
        ToggleButton,
        Menubar,
        Ripple,
        Tag
    ],
    providers: [
        provideAppInitializer(initializeServices),
        MapDataService,
        MapTileStreamService,
        InspectionSelectionService,
        {provide: INFO_MESSAGE_CONFIG, useValue: {...DEFAULT_INFO_MESSAGE_CONFIG, enabled: !environment.visualizationOnly}},
        ConfirmationService,
        InfoMessageService,
        JumpTargetService,
        AppStateService,
        SearchService,
        ClipboardService,
        EditorService,
        RightClickMenuService,
        DialogService,
        provideHttpClient(withFetch()),
        provideAnimationsAsync(),
        providePrimeNG({
            ripple: true,
            theme: {
                preset: ErdblickTheme,
                options: {
                    darkModeSelector: '.erdblick-dark'
                }
            }
        })
    ]
})
/** Root Angular module for the full erdblick application. */
export class AppModule {
}
