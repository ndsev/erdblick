import {ChangeDetectionStrategy, ChangeDetectorRef, Component, Input, OnDestroy} from '@angular/core';
import {Subscription} from 'rxjs';
import {DrawingToolsService} from './drawing-tools.service';
import {DrawingDocumentsService} from './drawing-documents.service';
import type {DrawingControlRow, DrawingHandle, DrawingMeasurementTag} from './drawing.model';

@Component({
    selector: 'drawing-measurement-tags',
    standalone: false,
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        @for (tag of tags; track tag.key) {
            <p-tag severity="secondary"><span>{{tag.key}} </span><span>{{tag.value}}</span></p-tag>
        }
    `
})
export class DrawingMeasurementTagsComponent {
    @Input() tags?: DrawingMeasurementTag[];
}

/** Modular vertex, curve-pair and text rows compose both aggregate and individual helpers. */
@Component({
    selector: 'drawing-control-rows',
    standalone: false,
    changeDetection: ChangeDetectionStrategy.OnPush,
    template: `
        @if (fields.orphanDraft(mapId,objectId,rows)) {
            <p class="field-error" role="status">{{fields.draftError || 'Another page has unapplied fields.'}}</p>
            <pre class="pending-fields">{{fields.draftText}}</pre>
            <button pButton type="button" [text]="true" (click)="fields.cancel()">Reset pending fields</button>
        }
        @for (row of rows; track row.path) {
            <section
                class="drawing-control-row"
                [attr.data-control-path]="row.path"
                (mouseenter)="highlight(row)"
                (mouseleave)="highlight()"
            >
                <div class="row-title">
                    <button
                        pButton
                        type="button"
                        [text]="true"
                        (click)="select(row)"
                        [attr.aria-label]="'Select '+row.label"
                    >{{row.label}}</button>
                    <drawing-measurement-tags [tags]="row.measurementTags" />
                    @if (row.curve) {
                        <button
                            pButton
                            type="button"
                            [text]="true"
                            [disabled]="disabled || fields.busy"
                            data-testid="drawing-curve-toggle"
                            (click)="fields.action(mapId,objectId,revision,row,'curve')"
                        >{{row.curve.enabled ? 'Straighten' : 'Bend'}}</button>
                    }
                    @if (row.vertexEdit) {
                        <button
                            pButton
                            type="button"
                            [text]="true"
                            [disabled]="disabled || fields.busy"
                            [attr.aria-label]="'Insert after '+row.label"
                            pTooltip="Insert vertex"
                            (click)="fields.action(mapId,objectId,revision,row,'insertVertex')"
                        >
                            <i class="pi pi-plus" aria-hidden="true"></i>
                        </button>
                        <button
                            pButton
                            type="button"
                            [text]="true"
                            [disabled]="disabled || fields.busy"
                            [attr.aria-label]="'Delete '+row.label"
                            pTooltip="Delete vertex"
                            (click)="fields.action(mapId,objectId,revision,row,'deleteVertex')"
                        >
                            <i class="pi pi-trash" aria-hidden="true"></i>
                        </button>
                    }
                </div>
                @if (row.kind === 'annotation') {
                    <drawing-label-field
                        [value]="fields.text(mapId,objectId,row)"
                        [disabled]="disabled || fields.busy"
                        (valueChange)="fields.inputText(mapId,objectId,revision,row,$event)"
                        (apply)="fields.applyFromUi()"
                    />
                }
                @for (field of row.fields; track field.path) {
                    <fieldset (focusin)="highlight(row,field.path)" [attr.aria-label]="field.label">
                        @if (row.fields.length > 1) {
                            <legend>{{field.label}}</legend>
                        }
                        <drawing-coordinate-fields
                            [nds]="fields.coordinateMode === 'NDS'"
                            [values]="fields.values(mapId,objectId,row,field.path)"
                            [delta]="fields.delta(mapId,objectId,row,field.path)"
                            (deltaChange)="fields.inputDelta(mapId,objectId,revision,row,field.path,$event)"
                            [disabled]="disabled || fields.busy"
                            (coordinateChange)="fields.input(mapId,objectId,revision,row,field.path,$event.axis,$event.value)"
                            (apply)="fields.applyFromUi()"
                        />
                    </fieldset>
                    @if (field.altitudePeers?.length) {
                        <small>Altitude moves the whole ellipse.</small>
                    }
                }
                @if (fields.isDirty(mapId,objectId,row)) {
                    @if (fields.error(mapId,objectId,row); as error) {
                        <p class="field-error" role="status">{{error}}</p>
                    }
                    <div class="row-actions">
                        <button
                            pButton
                            type="button"
                            size="small"
                            [disabled]="disabled || fields.busy || !!fields.error(mapId,objectId,row)"
                            (click)="fields.applyFromUi()"
                        >Apply</button>
                        <button
                            pButton
                            type="button"
                            size="small"
                            [text]="true"
                            [disabled]="fields.busy"
                            (click)="fields.cancel()"
                        >Reset</button>
                    </div>
                }
            </section>
        }
    `
})
export class DrawingControlRowsComponent implements OnDestroy {
    @Input() mapId = '';
    @Input() objectId = '';
    @Input() revision = 0;
    @Input() rows: DrawingControlRow[] = [];
    @Input() disabled = false;
    readonly fields;
    private readonly subscription: Subscription;
    /** Live field updates notify only mounted row controls, independently of native reads. */
    constructor(
        public readonly tools: DrawingToolsService,
        private readonly documents: DrawingDocumentsService,
        cdr: ChangeDetectorRef
    ) {
        this.fields = tools.helpers;
        this.subscription = this.fields.changed.subscribe(() => cdr.markForCheck());
    }
    /** Field focus highlights its actual control without replacing the mixed selection. */
    highlight(row?: DrawingControlRow, path?: string): void {
        const handle = row && (row.targets.find(item => item.path === path) ?? row.targets[0]);
        this.fields.setHighlight(
            handle
                ? {
                      mapId: this.mapId,
                      objectId: this.objectId,
                      path: handle.path,
                      kind: handle.kind === 'height' ? 'vertex' : (handle.kind ?? 'vertex'),
                      position: handle.position
                  }
                : undefined
        );
    }
    /** An explicit row selection shares map/automation semantics, with one active helper. */
    async select(row: DrawingControlRow): Promise<void> {
        const handle: DrawingHandle = row.targets[0];
        if (!handle) return;
        try {
            await this.documents.selectTarget({
                mapId: this.mapId,
                objectId: this.objectId,
                path: handle.path,
                kind: handle.kind === 'height' ? 'vertex' : (handle.kind ?? 'vertex'),
                position: handle.position
            });
            await this.tools.openSelectedHelpers();
        } catch (error) {
            this.documents.notify('fields', error);
        }
    }
    /** Retired pages stop observing live drags and release their transient highlight. */
    ngOnDestroy(): void {
        this.subscription.unsubscribe();
        this.fields.setHighlight();
    }
}
