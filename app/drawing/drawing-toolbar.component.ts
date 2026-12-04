import {DrawingDocumentsService} from './drawing-documents.service';
import {ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, HostListener, OnDestroy, ViewChild} from '@angular/core';
import {Popover} from 'primeng/popover';
import {ColorPickerChangeEvent} from 'primeng/colorpicker';
import {Subscription} from 'rxjs';
import {MenuItem} from 'primeng/api';
import {DrawingMeasurements,DrawingPlacement} from './drawing.model';
import {drawingMeasurementOptions} from './drawing-measurements.util';
import {DrawingToolsService} from './drawing-tools.service';
import type {DrawingTool} from './drawing.model';

/** Compact nonmodal map tools; contextual settings and the independent tray share one dock anchor. */
@Component({selector:'drawing-toolbar',standalone:false,changeDetection:ChangeDetectionStrategy.OnPush,templateUrl:'./drawing-toolbar.component.html',styleUrls:['../scss/drawing-toolbar.component.scss']})
export class DrawingToolbarComponent implements OnDestroy {
    readonly modes:{id:DrawingTool;label:string;icon:string}[]=[{id:'select',label:'Select / edit',icon:'near_me'},{id:'polyline',label:'Polyline',icon:'polyline'},{id:'pen',label:'Free drawing',icon:'draw'},{id:'point',label:'Point',icon:'add_location_alt'},{id:'polygon',label:'Polygon',icon:'pentagon'},{id:'ellipse',label:'Ellipse',icon:'circle'},{id:'annotation',label:'Text annotation',icon:'title'}];
    readonly units=[{label:'Meters',value:'meters'},{label:'Miles',value:'miles'}];
    focusKey='polyline';
    panel: 'menu'|'measurements'|'snap'|'surface'|'height'|'color'|'tools'='menu';
    heightDelta=0;
    menuItems:MenuItem[]=[];
    private popupTrigger?:HTMLElement;
    private nextPanel?:'snap';
    docking=false;
    position:{left:number;top:number}|null=null;
    availableWidth=window.innerWidth-16;
    trayHeight=320;
    private element?:HTMLElement;
    private observer?:ResizeObserver;
    private observedOptions?:HTMLElement;
    private frame?:number;
    private session?:{pointerId:number;x:number;y:number;left:number;top:number;handle:HTMLElement};
    private readonly subscription:Subscription;
    @ViewChild('options') options?:Popover;
    /** Observe the toolbar size, including wrapping and browser zoom. */
    @ViewChild('bar') set bar(value:ElementRef<HTMLElement>|undefined){this.observer?.disconnect();this.element=value?.nativeElement;if(this.element){this.observer=new ResizeObserver(()=>this.scheduleLayout());this.observer.observe(this.element);if(this.element.parentElement)this.observer.observe(this.element.parentElement);this.scheduleLayout();}}
    /** Keep control and document state owned by their services. */
    constructor(public readonly tools:DrawingToolsService,public readonly documents:DrawingDocumentsService,private readonly cdr:ChangeDetectorRef){
        this.position=tools.state.toolbarPosition.value;
        this.subscription=tools.changed.subscribe(()=>{this.cdr.markForCheck();this.scheduleLayout();});
        // Numeric results live in Deck; only changed guidance needs a toolbar check.
        let guidance='';
        this.subscription.add(tools.readoutChanged.subscribe(()=>{
            const next=JSON.stringify([tools.placementHint,tools.metricsHint]);
            if(next!==guidance){guidance=next;this.cdr.markForCheck();}
        }));
        this.subscription.add(documents.changed.subscribe(()=>{if(documents.trayVisible)tools.visible=true;this.cdr.markForCheck();this.scheduleLayout();}));
    }
    get selectedMode():DrawingTool{return ['distance','angle'].includes(this.tools.mode)?'polyline':this.tools.mode==='area'?'polygon':this.tools.mode;}
    get selectedLabel():string{return this.modes.find(item=>item.id===this.selectedMode)?.label.toLowerCase()??'';}
    get compact():boolean{return this.availableWidth<500;}
    get visibleModes(){return this.compact?this.modes.filter(item=>item.id==='select'||item.id===(this.selectedMode==='select'?'polyline':this.selectedMode)):this.modes;}
    get measurementOptions(){return drawingMeasurementOptions(this.tools.measurementFamily);}
    get measurementInterval():number{return (this.tools.configuredMeasurements.intervalMeters??100)/(this.tools.measurementUnit==='miles'?1609.344:1);}
    get documentStatus():string{const doc=this.documents.activeDocument;return doc?.saving?'Saving…':doc&&this.documents.dirty(doc)?'Unsaved':'Saved';}
    get documentStatusHint():string{const doc=this.documents.activeDocument;return this.documentName+(doc&&this.documents.dirty(doc)?' · Draft kept in this browser; Save keeps this document.':' · Saved in this browser');}
    get documentName():string{const name=this.documents.documents.get(this.documents.activeId)?.name;return name==='Untitled drawing'?'Unnamed drawing':name||'No active document';}
    get busy():boolean{return this.tools.preparing||this.tools.clearing||this.tools.measurementBusy||this.tools.measurementLoading||!!this.documents.workspaceBusy;}
    /** One anchored popover shows only the controls requested by its invoking button. */
    openPanel(panel:DrawingToolbarComponent['panel'],event:Event):void {
        const same=this.panel===panel;this.panel=panel;this.popupTrigger=event.currentTarget as HTMLElement;
        if(panel==='menu')this.menuItems=[
            {label:'Open in Editor',disabled:!this.documents.activeId,command:()=>{this.options?.hide();void this.openEditor();}},
            {label:'Snapping settings…',command:()=>{this.nextPanel='snap';this.options?.hide();}},
            {label:(this.documents.trayVisible?'Hide':'Show')+' Objects tray',command:()=>{this.toggleTray();this.options?.hide();}},
            {label:'Dock at top-right',command:()=>{this.snapTopRight();this.options?.hide();}}
        ];
        if(same)this.options?.toggle(event,this.popupTrigger);else this.options?.show(event,this.popupTrigger);
        requestAnimationFrame(()=>this.fitOptions());
    }
    /** Explicit raw editing uses the same quiescence and field validation as the tray. */
    async openEditor():Promise<void>{try{await this.documents.open(this.documents.activeId);}catch(error){this.documents.notify('editor',String(error));}}
    /** Report domain failures while preserving the current object and input owner. */
    async measurement(value:DrawingMeasurements,unit?:'meters'|'miles'):Promise<void>{
        try{await this.tools.configureMeasurements(value,unit);}catch(error){this.documents.notify('measurements',String(error));}
    }
    /** Checkbox choices remain configured while the master display toggle is off. */
    measurementOption(key:keyof DrawingMeasurements,checked:boolean):void{void this.measurement({[key]:checked});}
    /** Store physical marker distance; changing units only changes its displayed number. */
    interval(event:Event):void{void this.measurement({intervalMeters:+(event.target as HTMLInputElement).value*(this.tools.measurementUnit==='miles'?1609.344:1)});}
    /** Context actions keep errors in the same notification owner as object edits. */
    async context(action:'new'|'clear'|'undo'):Promise<void>{try{if(action==='new')await this.tools.newDrawing();else if(action==='clear')await this.tools.clear();else this.tools.backspace();}catch(error){this.documents.notify('tool',String(error));}}
    /** Report failed tool transitions without an unhandled event promise. */
    async select(mode:DrawingTool):Promise<void>{try{await this.tools.select(mode);}catch(error){this.documents.notify('tool',String(error));}}
    /** Snap is independent of the held Shift angle constraint. */
    snap():void{this.tools.snapGeometry=!this.tools.snapGeometry;this.tools.changed.next();}
    /** Hiding the tray preserves its workspace and editing target. */
    toggleTray():void{this.documents.trayVisible=!this.documents.trayVisible;this.tools.highlight('');this.documents.changed.next();}
    /** Canonical PrimeNG picker keeps focus while dragging its spectrum. */
    color(event:ColorPickerChangeEvent):void{event.originalEvent.preventDefault();if(typeof event.value==='string')this.tools.setColor(event.value.startsWith('#')?event.value:'#'+event.value);}
    /** Exact color entry is available without manipulating the picker spectrum. */
    colorText(event:Event):void{const value=(event.target as HTMLInputElement).value;if(/^#[0-9a-f]{6}$/i.test(value))this.tools.setColor(value);else this.documents.notify('color','Enter a six-digit color such as #2266cc.');}
    /** Commit numeric settings only after editing has completed. */
    tolerance(event:Event):void{const value=+(event.target as HTMLInputElement).value;if(Number.isFinite(value)&&value>=2&&value<=30)this.tools.snapTolerance=value;else this.documents.notify('snap','Tolerance must be between 2 and 30 pixels.');this.tools.changed.next();}
    /** Read-only selection enters editing through the same helper path as Enter. */
    async resume():Promise<void>{try{if(this.tools.editing?.readOnly)await this.tools.openSelectedHelpers();else this.tools.start();}catch(error){this.documents.notify('tool',String(error));}}
    /** Ellipsoidal height is explicit for 3D placement. */
    elevation(event:Event):void{const value=+(event.target as HTMLInputElement).value;if(Number.isFinite(value))this.tools.setElevation(value);}
    async placement(mode:DrawingPlacement):Promise<void>{try{await this.tools.setPlacement(mode);}catch(error){this.documents.notify('placement',String(error));}}
    async editHeight(event:Event):Promise<void>{
        try{if(this.tools.editing){await this.tools.openSelectedHelpers(true);return;}this.tools.beginHeightEdit();this.heightDelta=0;this.openPanel('height',event);}
        catch(error){this.documents.notify('height',String(error));}
    }
    height(value:number,delta=false):void{if(!Number.isFinite(value))return;this.tools.previewHeight(delta?(this.tools.heightEdit?.original[2]??0)+value:value);}
    async applyHeight():Promise<void>{try{await this.tools.applyHeightEdit();this.options?.hide();}catch(error){this.documents.notify('height',String(error));}}
    moveHeightVertex():void{this.tools.cancelHeightEdit();this.tools.placeSelectedVertex();this.panel='menu';this.options?.hide();}
    async surfaceTriangles():Promise<void>{try{await this.tools.toggleSurfaceTriangles();}catch(error){this.documents.notify('surface',String(error));}}
    /** Return focus from the options popover to its invoking control. */
    focusOptions():void {
        if(this.observedOptions)this.observer?.unobserve(this.observedOptions);
        this.observedOptions=undefined;
        if(this.panel==='height')this.tools.cancelHeightEdit();
        const next=this.nextPanel;this.nextPanel=undefined;
        if(next)requestAnimationFrame(()=>{
            if(!this.popupTrigger?.isConnected)return;
            this.panel=next;this.options?.show(new Event('click'),this.popupTrigger);this.cdr.markForCheck();
        });
        else if(this.popupTrigger?.isConnected)this.popupTrigger.focus();
    }
    /** Move keyboard focus into the requested settings without leaving it on a removed menu item. */
    focusPanel():void {
        this.observedOptions=this.options?.container??undefined;
        if(this.observedOptions)this.observer?.observe(this.observedOptions);
        this.fitOptions();
        this.options?.container?.querySelector<HTMLElement>('[role="menu"],button:not([disabled]),input:not([disabled])')?.focus();
    }
    /** Keep the flipped PrimeNG popover inside the usable viewport, including its padding. */
    fitOptions():void {
        const panel=this.options?.container,target=this.options?.target as HTMLElement|undefined;
        if(!panel||!target)return;
        const bounds=target.getBoundingClientRect(),gap=8;
        const left=Math.max(8,Math.min(bounds.left,window.innerWidth-panel.offsetWidth-8));
        const flipped=bounds.bottom+gap+panel.offsetHeight>window.innerHeight-8&&bounds.top-panel.offsetHeight-gap>=48;
        const top=Math.max(48,Math.min(flipped?bounds.top-panel.offsetHeight-gap:bounds.bottom+gap,window.innerHeight-panel.offsetHeight-8));
        // PrimeNG's theme margin otherwise adds a second offset after positioning.
        panel.style.margin='0';panel.classList.toggle('p-popover-flipped',flipped);
        panel.setAttribute('data-p-popover-flipped',String(flipped));
        panel.style.left=(left+window.scrollX)+'px';panel.style.top=(top+window.scrollY)+'px';
        panel.style.setProperty('--p-popover-arrow-left',`calc(${bounds.left+bounds.width/2-left}px - var(--p-popover-arrow-offset))`);
    }
    /** One animation frame batches owner-view resize and toolbar content changes. */
    private scheduleLayout():void{if(this.frame===undefined)this.frame=requestAnimationFrame(()=>{this.frame=undefined;this.keepInViewport();this.fitOptions();});}
    /** Reset the persistent dock preference. */
    snapTopRight():void{this.tools.state.toolbarPosition.next(null);this.keepInViewport();}
    /** Capture the grip so moving the toolbar cannot draw or pan. */
    beginDrag(event:PointerEvent):void{if(event.button!==0||this.session||!this.element)return;event.preventDefault();event.stopPropagation();this.options?.hide();const bounds=this.element.getBoundingClientRect(),handle=event.currentTarget as HTMLElement;this.session={pointerId:event.pointerId,x:event.clientX,y:event.clientY,left:bounds.left,top:bounds.top,handle};handle.setPointerCapture(event.pointerId);}
    /** Apply deltas to the captured starting bounds. */
    drag(event:PointerEvent):void{const session=this.session;if(!session||session.pointerId!==event.pointerId)return;this.place(session.left+event.clientX-session.x,session.top+event.clientY-session.y);const bounds=this.bounds();this.docking=!!this.position&&!!this.element&&Math.abs(this.position.left+this.dockWidth-bounds.right+8)<28&&Math.abs(this.position.top-bounds.top-8)<28;}
    /** Releasing near the owning view's corner activates the top-right dock. */
    endDrag(event?:PointerEvent):void{const session=this.session;if(!session||(event&&session.pointerId!==event.pointerId))return;this.session=undefined;if(session.handle.hasPointerCapture(session.pointerId))session.handle.releasePointerCapture(session.pointerId);const bounds=this.bounds();const docked=this.position&&this.element&&Math.abs(this.position.left+this.dockWidth-bounds.right+8)<28&&Math.abs(this.position.top-bounds.top-8)<28;this.docking=false;this.tools.state.toolbarPosition.next(docked?null:this.position);this.keepInViewport();}
    /** Moving the grip is available to keyboard users too. */
    moveWithKeyboard(event:KeyboardEvent):void{if(!this.element||!event.altKey||!event.key.startsWith('Arrow'))return;event.preventDefault();event.stopPropagation();const bounds=this.element.getBoundingClientRect(),step=event.shiftKey?40:10;this.place(bounds.left+(event.key==='ArrowRight'?step:event.key==='ArrowLeft'?-step:0),bounds.top+(event.key==='ArrowDown'?step:event.key==='ArrowUp'?-step:0));this.tools.state.toolbarPosition.next(this.position);}
    /** Roving focus follows toolbar convention and leaves typing to contextual inputs. */
    navigate(event:KeyboardEvent):void {
        if(event.defaultPrevented||event.altKey||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return;
        const controls=Array.from(this.element!.querySelectorAll<HTMLElement>('.tool-strip button:not(:disabled),.tool-strip input:not(:disabled)'));
        const index=controls.indexOf(event.target as HTMLElement);
        if(index<0)return;
        const next=event.key==='Home'?0:event.key==='End'?controls.length-1:(index+(event.key==='ArrowLeft'?-1:1)+controls.length)%controls.length;
        event.preventDefault();event.stopPropagation();controls[next]?.focus();
    }
    /** Keep exactly one toolbar tab stop, including its picker and movable grip. */
    trackFocus(event:FocusEvent):void {
        const key=(event.target as HTMLElement).dataset['focus'];if(key)this.focusKey=key;
    }

    get toolbarWidth():number{return this.element?.offsetWidth??0;}
    get dockWidth():number{return this.element?.parentElement?.offsetWidth??this.element?.offsetWidth??0;}
    /** Reserve the navigation column and bottom scale area inside the owning view. */
    private bounds():{left:number;top:number;right:number;bottom:number}{
        const view=this.tools.viewBounds;
        const controls=Math.ceil(parseFloat(getComputedStyle(document.documentElement).fontSize)*4)+8;
        return{left:Math.max(0,view?.left??0)+(this.tools.controlsOnLeft?controls:0),top:Math.max(40,view?.top??40),right:Math.min(window.innerWidth,view?.right??window.innerWidth)-(this.tools.controlsOnLeft?0:controls),bottom:Math.min(window.innerHeight,view?.bottom??window.innerHeight)-80};
    }
    /** Resizing or changing split-view layouts preserves reachability. */
    @HostListener('window:resize') keepInViewport():void{if(!this.element||this.session)return;const bounds=this.bounds();const saved=this.tools.state.toolbarPosition.value;this.place(saved?.left??bounds.right-this.dockWidth-8,saved?.top??bounds.top+8);}
    /** Size the separate tray within the space below the compact toolbar. */
    private place(left:number,top:number):void{if(!this.element)return;const bounds=this.bounds();this.availableWidth=Math.max(160,bounds.right-bounds.left-16);if(this.compact&&!this.visibleModes.some(item=>item.id===this.focusKey)&&this.modes.some(item=>item.id===this.focusKey))this.focusKey='select';this.position={left:Math.max(bounds.left+8,Math.min(left,bounds.right-this.dockWidth-8)),top:Math.max(bounds.top+8,Math.min(top,bounds.bottom-this.element.offsetHeight-48))};this.trayHeight=Math.max(80,bounds.bottom-this.position.top-this.element.offsetHeight-16);this.cdr.markForCheck();}
    /** Retire pointer, observer and frame lifetimes on teardown. */
    ngOnDestroy():void{this.endDrag();this.observer?.disconnect();if(this.frame!==undefined)cancelAnimationFrame(this.frame);this.subscription.unsubscribe();}
}
