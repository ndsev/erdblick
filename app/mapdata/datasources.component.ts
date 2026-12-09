import { HttpClient } from '@angular/common/http';
import { ChangeDetectorRef, Component, HostListener, OnDestroy, ViewChild } from '@angular/core';
import { JSONSchema7 } from 'json-schema';
import { Subscription } from 'rxjs';
import { MapDataService } from './mapdata.service';
import { AppDialogComponent } from '../layout/app-dialog.component';
import { DATASOURCES_EDITOR_DIALOG_LAYOUT_ID } from "../layout/layout.model";
import { LayoutService } from "../layout/layout.service";
import { AppStateService } from "../appstate/appstate.service";
import { DialogStackService } from '../layout/dialog-stack.service';
import { EditorService } from '../editor/editor.service';
import { InfoMessageService } from '../diagnostics/info.service';

@Component({
    selector: 'datasources',
    template: `
        <app-dialog header="DataSource Configuration Editor"
                    [(visible)]="dialogVisible"
                    [modal]="false"
                    #editorDialog
                    (onShow)="onEditorDialogShow()"
                    (onHide)="onEditorDialogHide()"
                    class="editor-dialog datasource-dialog"
                    [persistLayout]="true" [layoutId]="dialogLayoutId"
                    [contentStyle]="loading ? {'overflow-y': 'hidden'} : {}"
                    [closeOnEscape]="false">
            @if (loading) {
                <div class="spinner datasource-loading-spinner" data-testid="datasources-loading">
                    <p-progressSpinner ariaLabel="loading"/>
                </div>
            } @else if (errorMessage) {
                <div class="editor-actions datasource-message-actions">
                    <div class="editor-actions-left">
                        <p-button (click)="closeEditorDialog($event)" label="Close" icon="pi pi-times"></p-button>
                        <div class="editor-status">
                            <div class="editor-status-warning" role="status" data-testid="datasources-error">
                                {{ errorMessage }}
                            </div>
                        </div>
                    </div>
                </div>
            } @else {
                <editor [sessionId]="datasourcesEditorSessionId"></editor>
                <div class="editor-actions datasource-editor-actions">
                    <div class="editor-actions-left">
                        @if (!readOnly) {
                            <p-button (click)="applyEditedDatasourceConfig()" label="Apply" icon="pi pi-check"
                                      [disabled]="!wasModified"></p-button>
                        }
                        <p-button (click)="closeEditorDialog($event)" [label]='this.wasModified ? "Discard" : "Close"'
                                  icon="pi pi-times"></p-button>
                        @if (readOnly) {
                            <div class="editor-status">
                                <div class="editor-status-warning">Data Source configuration is read-only.</div>
                            </div>
                        } @else if (datasourceModelHidden) {
                            <div class="editor-status">
                                <div class="editor-status-warning">
                                    Data Source is not readable but is writable. Applying changes will overwrite the configuration.
                                </div>
                            </div>
                        } @else {
                            <div class="editor-shortcuts">
                                <div>Press <span style="color: grey">Ctrl-S/Cmd-S</span> to save changes</div>
                                <div>Press <span style="color: grey">Esc</span> to quit</div>
                            </div>
                        }
                    </div>
                </div>
            }
        </app-dialog>
        <app-dialog header="Warning!" [(visible)]="warningDialogVisible" [modal]="true" #warningDialog
                  [closeOnEscape]="false" (onShow)="onWarningShow()">
            <p>You have already edited the datasource configuration. Do you really want to discard the changes?</p>
            <div style="margin: 0.5em 0; display: flex; flex-direction: row; align-content: center; gap: 0.5em;">
                <p-button (click)="applyEditedDatasourceConfig(); warningDialog.close($event)" label="Save"></p-button>
                <p-button (click)="warningDialog.close($event)" label="Cancel"></p-button>
                <p-button (click)="closeWarningAndEditor($event)" label="Discard"></p-button>
            </div>
        </app-dialog>
    `,
    standalone: false
})
/**
 * Hosts the datasource configuration editor and mediates loading, editing, and applying
 * backend datasource configuration without leaving the viewer.
 */
export class DatasourcesComponent implements OnDestroy {
    readonly dialogLayoutId = DATASOURCES_EDITOR_DIALOG_LAYOUT_ID;
    readonly datasourcesEditorSessionId = 'datasources-editor';
    warningDialogVisible = false;
    wasModified = false;
    dataSourcesConfig = '';
    model: any = {};
    schema: JSONSchema7 = {};
    loading = false;
    errorMessage = '';
    readOnly = true;
    datasourceModelHidden = false;

    @ViewChild('editorDialog') editorDialog: AppDialogComponent | undefined;
    @ViewChild('warningDialog') warningDialog: AppDialogComponent | undefined;

    private configSubscription?: Subscription;
    private editorRevision = 0;
    private editedConfigSourceSubscription: Subscription = new Subscription();
    private saveRequestedSubscription: Subscription = new Subscription();

    /** Wires shared dialog, editor, and map services used by the datasource editor. */
    constructor(private readonly messageService: InfoMessageService,
        public readonly stateService: AppStateService,
        public readonly editorService: EditorService,
        private readonly http: HttpClient,
        private readonly mapInfo: MapDataService,
        private readonly dialogStack: DialogStackService,
        public readonly layout: LayoutService,
        private readonly cdr: ChangeDetectorRef) { }

    get dialogVisible(): boolean {
        return this.layout.isDialogOpen(this.dialogLayoutId);
    }

    set dialogVisible(visible: boolean) {
        this.layout.setDialogOpen(this.dialogLayoutId, visible);
    }

    /** Initializes the editor session whenever the datasource dialog becomes visible. */
    onEditorDialogShow() {
        this.loadConfigEditor();
        this.dialogStack.bringToFront(this.editorDialog);
    }

    /**
     * Tears down editor state when the dialog closes so stale subscriptions do not linger.
     * Retire the GET as well, so a late reply cannot recreate the closed session.
     */
    onEditorDialogHide() {
        this.cleanupEditorSubscriptions();
        this.editorService.closeSession(this.datasourcesEditorSessionId);
        this.warningDialogVisible = false;
        this.wasModified = false;
    }

    /** Cancel unfinished reads and release the editor session with its host. */
    ngOnDestroy(): void {
        this.onEditorDialogHide();
    }

    /** Reloads the datasource configuration into a fresh editor session. */
    loadConfigEditor() {
        this.cleanupEditorSubscriptions();
        this.getConfig();
    }

    /**
     * Posts the edited datasource configuration back to the backend.
     * Rejects empty/read-only edits and clears the modified flag before the response.
     */
    applyEditedDatasourceConfig() {
        if (this.readOnly) {
            return;
        }
        const configData = this.editorService.getSessionSource(this.datasourcesEditorSessionId).replace(/\n+$/, '');
        if (!configData) {
            this.messageService.showError('Cannot apply an empty configuration definition!');
            return;
        }
        this.postConfig(configData);
        this.dataSourcesConfig = configData;
        this.wasModified = false;
        this.warningDialogVisible = false;
        this.editorService.updateSessionSource(this.datasourcesEditorSessionId, configData);
    }

    /** Persists datasource configuration changes and refreshes map content after the backend accepts them. */
    private postConfig(config: string) {
        this.loading = true;
        const revision = this.editorRevision;
        this.http.post('config', config, { observe: 'response', responseType: 'text' }).subscribe({
            next: (data: any) => {
                this.messageService.showSuccess(data.body);
                setTimeout(() => {
                    if (revision === this.editorRevision) {
                        this.loading = false;
                        this.cdr.markForCheck();
                    }
                    void this.mapInfo.reloadDataSources().catch(error => console.error("Failed to refresh datasources.", error));
                }, 2000);
            },
            error: error => {
                this.messageService.showError(`Could not save datasource configuration: ${error.message}`, {cause: error});
                if (revision === this.editorRevision) {
                    this.loading = false;
                    this.cdr.markForCheck();
                }
            }
        });
    }

    /** Fetches the current datasource configuration and opens it in the shared JSON editor. */
    private getConfig() {
        this.readOnly = true;
        this.datasourceModelHidden = false;
        this.errorMessage = '';
        this.loading = true;
        this.configSubscription = this.http.get('config').subscribe({
            next: (data: any) => {
                try {
                    if (!data) {
                        this.errorMessage = 'Unknown error: DataSources configuration data is missing!';
                        return;
                    }
                    if (!data['model']) {
                        this.errorMessage = 'Unknown error: DataSources config file data is missing!';
                        return;
                    }
                    if (!data['schema']) {
                        this.errorMessage = 'Unknown error: DataSources schema file data is missing!';
                        return;
                    }
                    this.readOnly = data['readOnly'] ?? true;
                    this.datasourceModelHidden = data['datasourceConfigUnavailable'] === true;
                    if (this.datasourceModelHidden && this.readOnly) {
                        const reason = data['datasourceConfigUnavailableReason'] ?? 'unknown';
                        this.errorMessage = reason === 'getConfigDisabled'
                            ? 'Data Source configuration is disabled: GET and POST are disabled.'
                            : `Data Source configuration is unavailable: ${reason}`;
                        return;
                    }
                    this.schema = data['schema'];
                    this.model = data['model'];
                    this.dataSourcesConfig = JSON.stringify(this.model, null, 2);
                    this.editorService.createSession({
                        id: this.datasourcesEditorSessionId,
                        source: `${this.dataSourcesConfig}\n\n\n\n\n`,
                        language: 'json',
                        readOnly: this.readOnly
                    });
                    const session = this.editorService.getSession(this.datasourcesEditorSessionId);
                    if (!session) {
                        return;
                    }
                    this.editedConfigSourceSubscription = session.source$.subscribe(editedStyleSource => {
                        this.wasModified = editedStyleSource.replace(/\n+$/, '') !== this.dataSourcesConfig.replace(/\n+$/, '');
                    });
                    this.saveRequestedSubscription = this.editorService.onSaveRequested(this.datasourcesEditorSessionId)?.subscribe(() => {
                        this.applyEditedDatasourceConfig();
                    }) ?? new Subscription();
                } catch (error) {
                    this.errorMessage = `Could not open datasource configuration: ${error instanceof Error ? error.message : String(error)}`;
                } finally {
                    this.finishConfigLoad();
                }
            },
            error: error => {
                this.errorMessage = `Could not load datasource configuration: ${error.message}`;
                this.finishConfigLoad();
            }
        });
    }

    /** All success, early-return and failure paths settle without another input event. */
    private finishConfigLoad(): void {
        this.loading = false;
        if (this.errorMessage) console.warn(this.errorMessage);
        this.cdr.markForCheck();
    }

    /** Closes the editor or opens the discard warning when unsaved changes are present. */
    closeEditorDialog(event: any) {
        event.stopPropagation();
        if (this.wasModified) {
            this.warningDialogVisible = true;
            return;
        }
        this.warningDialogVisible = false;
        this.dialogVisible = false;
    }

    /** Discards pending edits and then closes the editor dialog. */
    closeWarningAndEditor(event: any) {
        this.wasModified = false;
        this.closeEditorDialog(event);
    }

    @HostListener('window:keydown', ['$event'])
    /** Handles the shared Escape behavior for the datasource editor and its discard warning. */
    onWindowKeydown(event: KeyboardEvent) {
        if (event.key !== 'Escape' || !this.dialogVisible) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (this.warningDialogVisible) {
            this.warningDialogVisible = false;
            return;
        }
        this.closeEditorDialog(event);
    }

    /** Keeps the warning dialog above other floating dialogs when it opens. */
    protected onWarningShow() {
        this.dialogStack.bringToFront(this.warningDialog);
    }

    /** Resets editor-related subscriptions before a fresh session is created. */
    private cleanupEditorSubscriptions() {
        this.editorRevision++;
        this.configSubscription?.unsubscribe();
        this.configSubscription = undefined;
        this.editedConfigSourceSubscription.unsubscribe();
        this.saveRequestedSubscription.unsubscribe();
        this.editedConfigSourceSubscription = new Subscription();
        this.saveRequestedSubscription = new Subscription();
    }
}
