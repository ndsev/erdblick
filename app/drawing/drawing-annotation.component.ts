import {AfterViewInit, ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, HostListener, OnDestroy, ViewChild} from '@angular/core';
import {Popover} from 'primeng/popover';
import {Subscription} from 'rxjs';
import {DrawingToolsService} from './drawing-tools.service';
import {DrawingDocumentsService} from './drawing-documents.service';

/** A pending label belongs to its geographic anchor, independently of toolbar placement. */
@Component({selector:'drawing-annotation',standalone:false,changeDetection:ChangeDetectionStrategy.OnPush,template:`
    <span #anchor class="annotation-anchor" aria-hidden="true" [style.left.px]="position[0]" [style.top.px]="position[1]"></span>
    <p-popover #popover appendTo="body" ariaLabel="Add annotation" [dismissable]="false" [baseZIndex]="30000"
               (onShow)="focusText()" (onHide)="hidden()">
        <form data-testid="drawing-annotation-popover" class="annotation-form" (submit)="add($event)" (keydown)="key($event)">
            <label for="drawing-annotation-text">Text label</label>
            <input #text pInputText id="drawing-annotation-text" aria-label="Annotation text" maxlength="4096" autocomplete="off"
                   [value]="tools.annotation" (input)="tools.previewAnnotation(text.value)" placeholder="Enter annotation"/>
            <div class="annotation-actions">
                <button pButton type="submit" icon="pi pi-plus" aria-label="Add annotation" [disabled]="!tools.annotation.trim()">Add</button>
                <button pButton type="button" icon="pi pi-trash" severity="danger" [text]="true" aria-label="Delete annotation" (click)="remove()">Delete</button>
            </div>
            <small>Enter to add · Esc to delete</small>
        </form>
    </p-popover>
`,styles:[`.annotation-anchor{position:fixed;width:1px;height:1px;pointer-events:none}.annotation-form{display:flex;flex-direction:column;gap:.5rem;width:min(260px,calc(100vw - 64px))}.annotation-form input{width:100%;min-width:0}.annotation-actions{display:flex;justify-content:flex-end;gap:.5rem}.annotation-form small{color:var(--p-text-muted-color)}`]})
export class DrawingAnnotationComponent implements AfterViewInit, OnDestroy {
    @ViewChild('anchor') anchor?:ElementRef<HTMLElement>;
    @ViewChild('popover') popover?:Popover;
    @ViewChild('text') text?:ElementRef<HTMLInputElement>;
    position:[number,number]=[0,0];
    private opened=false;
    private destroyed=false;
    private frame?:number;
    private readonly subscription=new Subscription();
    /** Reproject on tool/view transitions, independently of scalar measurement updates. */
    constructor(public readonly tools:DrawingToolsService,private readonly documents:DrawingDocumentsService,private readonly cdr:ChangeDetectorRef){
        this.subscription.add(tools.changed.subscribe(()=>this.schedule()));
        this.subscription.add(documents.changed.subscribe(()=>this.schedule()));
    }
    /** Attach the geographic anchor only after its element exists. */
    ngAfterViewInit():void{this.schedule();}
    @HostListener('window:resize') resize():void{this.schedule();}
    /** Preserve the pending label through PrimeNG's automatic resize dismissal. */
    hidden():void{this.opened=false;this.schedule();}
    /** Focus the textbox after PrimeNG attaches the overlay. */
    focusText():void{this.text?.nativeElement.focus({preventScroll:true});}
    /** Coalesce camera, component and source notifications into one overlay update. */
    private schedule():void{
        if(this.destroyed||this.frame!==undefined)return;
        this.frame=requestAnimationFrame(()=>{this.frame=undefined;this.update();});
    }
    /** PrimeNG owns edge flipping; the renderer owns geographic projection. */
    private update():void{
        const position=this.tools.visible&&this.tools.annotationPrompt&&this.tools.compatibleView&&!this.documents.dialog?this.tools.annotationPosition:undefined;
        if(!position){if(this.opened){this.opened=false;this.popover?.hide();}return;}
        this.position=position;this.cdr.detectChanges();
        if(!this.opened&&this.anchor&&this.popover){this.opened=true;this.popover.show(new Event('click'),this.anchor.nativeElement);}
        else this.popover?.align();
    }
    /** Enter submits the textbox; IME composition and button activation retain their semantics. */
    key(event:KeyboardEvent):void{
        if(event.key==='Escape'){event.preventDefault();event.stopPropagation();if(!event.isComposing)this.remove();}
        else if(event.key==='Enter'&&event.target instanceof HTMLInputElement){event.preventDefault();event.stopPropagation();if(!event.isComposing)this.add();}
    }
    /** Commit through shared native authoring and return focus to the map. */
    add(event?:Event):void{event?.preventDefault();if(!this.tools.annotation.trim())return;this.tools.completeAnnotation(this.tools.annotation);this.tools.focusView();}
    /** Discard only the pending annotation; no placeholder enters the document. */
    remove():void{this.tools.cancelGesture();this.tools.focusView();}
    /** Retire frames; PrimeNG releases its overlay and document listeners. */
    ngOnDestroy():void{this.destroyed=true;if(this.frame!==undefined)cancelAnimationFrame(this.frame);this.subscription.unsubscribe();}
}
