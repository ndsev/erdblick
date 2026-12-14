import { Component, ViewChild } from '@angular/core';
import { AppDialogComponent } from '../layout/app-dialog.component';
import { KEYBOARD_DIALOG_LAYOUT_ID } from "../layout/layout.model";
import { LayoutService } from "../layout/layout.service";
import { AppStateService } from "../appstate/appstate.service";
import { DialogStackService } from '../layout/dialog-stack.service';

@Component({
    selector: 'keyboard-dialog',
    template: `
        <app-dialog header="Keyboard Controls" [(visible)]="dialogVisible" [position]="'center'"
                  [resizable]="false" [modal]="false" [closeOnEscape]="false" [draggable]="true" class="pref-dialog"
                  [persistLayout]="true" [layoutId]="dialogLayoutId"
                  #keyboardDialog (onShow)="onDialogShow()">
            <div class="keyboard-dialog">
                <p-tabs [(value)]="activeTab">
                    <p-tablist>
                        @for (tab of shortcuts; track tab.name) {
                            <!-- PrimeNG tabs stop keydown propagation before the dialog stack sees Escape. -->
                            <p-tab [value]="tab.name" (keydown.escape)="close()">{{tab.name}}</p-tab>
                        }
                    </p-tablist>
                    <p-tabpanels>
                        @for (tab of shortcuts; track tab.name) {
                            <p-tabpanel [value]="tab.name">
                                @for (group of tab.groups; track group.name) {
                                    @if (group.name) { <h4>{{group.name}}</h4> }
                                    <ul class="keyboard-list">
                                        @for (hint of group.hints; track hint[1]) {
                                            <li>
                                                <div class="key-multi">
                                                    @for (key of hint[0].split(' + '); track $index) {
                                                        <kbd>{{key}}</kbd>
                                                    }
                                                </div>
                                                <span class="control-desc">{{hint[1]}}</span>
                                            </li>
                                        }
                                    </ul>
                                }
                            </p-tabpanel>
                        }
                    </p-tabpanels>
                </p-tabs>
            </div>
            <p-button (click)="close()" label="Close" icon="pi pi-times"></p-button>
        </app-dialog>
    `,
    standalone: false
})
/** Static keyboard shortcut reference dialog. */
export class KeyboardComponent {
    activeTab = 'General';
    readonly shortcuts = [
        {name: 'General', groups: [
            {name: '', hints: [
                ['Ctrl + K', 'Open Search'],
                ['Ctrl + J', 'Zoom to Focused Inspection'],
                ['M', 'Open Maps & Styles Panel'],
                ['W', 'Move Camera Up'],
                ['A', 'Move Camera Left'],
                ['S', 'Move Camera Down'],
                ['D', 'Move Camera Right'],
                ['Q', 'Zoom In'],
                ['E', 'Zoom Out'],
                ['R', 'Reset Camera Orientation'],
                ['Ctrl + X', 'Open Viewport Statistics'],
                ['Ctrl + Left <-', 'Cycle through Viewers to the left'],
                ['Ctrl + Right ->', 'Cycle through Viewers to the right'],
                ['Ctrl + Left Click', 'Open inspection and lock it immediately']
            ]}
        ]},
        {name: 'Drawing', groups: [
            {name: 'On the map', hints: [
                ['Shift', 'Hold to constrain direction to 45° steps. Geometry snaps take priority.'],
                ['Backspace', 'Remove the last placed position. Repeat to remove earlier positions.'],
                ['Esc', 'Stop placement without adding the cursor point.']
            ]},
            {name: 'Selection and editing', hints: [
                ['Enter', 'Edit the selection or reopen its helper when enabled.'],
                ['Delete', 'Remove the focused vertex when allowed.'],
                ['Esc', 'Cancel the current edit, dismiss the helper, then leave editing, one step per press.'],
                ['Enter / Esc', 'Apply or cancel a label or changes in the helper.']
            ]},
            {name: 'History outside text fields and the GeoJSON editor', hints: [
                ['Ctrl/Cmd + Z', 'Undo.'],
                ['Ctrl/Cmd + Y', 'Redo. Ctrl/Cmd + Shift + Z also works.']
            ]},
            {name: 'Toolbar', hints: [
                ['Tab', 'Enter or leave the toolbar.'],
                ['← / →', 'Move between tools. Use ↑ / ↓ in the vertical toolbar.'],
                ['Home / End', 'Go to the first or last available tool.'],
                ['Enter / Space', 'Activate the focused control.'],
                ['Esc', 'Close the innermost open settings or toolbar.']
            ]},
            {name: 'Floating grip and helper header', hints: [
                ['Alt + Arrows', 'Move by 10 px. Hold Shift to move by 40 px.'],
                ['Esc', 'Cancel a helper drag.']
            ]},
            {name: 'Objects tray', hints: [
                ['↑ / ↓', 'Move between rows. Home and End jump to the first and last.'],
                ['Space', 'Select the focused object.'],
                ['Enter', 'Select the object or edit the selected object.'],
                ['F2', 'Rename the focused object. Enter saves and Esc cancels.'],
                ['Arrows', 'Resize by 20 px on the resize handle.']
            ]}
        ]}
    ];
    readonly dialogLayoutId = KEYBOARD_DIALOG_LAYOUT_ID;

    @ViewChild('keyboardDialog') keyboardDialog?: AppDialogComponent;

    constructor(public stateService: AppStateService,
        private dialogStack: DialogStackService,
        public readonly layout: LayoutService) { }

    get dialogVisible(): boolean {
        return this.layout.isDialogOpen(this.dialogLayoutId);
    }

    set dialogVisible(visible: boolean) {
        this.layout.setDialogOpen(this.dialogLayoutId, visible);
    }

    /** Promotes the keyboard-help dialog above other overlays. */
    onDialogShow() {
        this.activeTab = 'General';
        this.dialogStack.bringToFront(this.keyboardDialog);
    }

    /** Closes the keyboard-help dialog. */
    close() {
        this.dialogVisible = false;
    }
}
