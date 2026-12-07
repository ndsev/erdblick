import {AfterViewInit, ChangeDetectionStrategy, ChangeDetectorRef, Component, ElementRef, HostListener, OnDestroy, QueryList, ViewChild, ViewChildren} from '@angular/core';
import {Subscription} from 'rxjs';
import {DrawingToolsService} from './drawing-tools.service';
import {DrawingDocumentsService} from './drawing-documents.service';
import type {DrawingHelper} from './drawing-helpers.controller';
import {AppDragController} from '../layout/app-drag.controller';

/** Presentation coordinates are transient; all selected cards remain expanded. */
interface HelperCard {
    key:string; helper?:DrawingHelper; left:number; top:number; width:number; height:number;
    outside:boolean; leader?:string; offset:number; positioned:boolean;
    anchor?:[number,number]; manualOffset?:[number,number];
}

/** Nonmodal map-anchored helpers share one projection frame and explicit focus owner. */
@Component({selector:'drawing-helpers',standalone:false,changeDetection:ChangeDetectionStrategy.OnPush,
    templateUrl:'./drawing-helpers.component.html',styleUrls:['./drawing-helpers.component.scss']})
export class DrawingHelpersComponent implements AfterViewInit,OnDestroy {
    @ViewChildren('surface') surfaces!:QueryList<ElementRef<HTMLElement>>;
    @ViewChild('navigation') navigation?:ElementRef<HTMLElement>;
    cards:HelperCard[]=[];
    focused='';
    maxHeight=420;
    navLeft=8;
    navTop=8;
    private frame?:number;
    private focusPending='';
    private focusField?:string;
    private observer?:ResizeObserver;
    private mainbar?:HTMLElement;
    private footer?:HTMLElement;
    private readonly subscriptions=new Subscription();
    private readonly observed=new Set<HTMLElement>();
    private layoutChanged=true;
    private lastBounds='';
    private readonly dragController=new AppDragController();
    private dragging?:{card:HelperCard;offset?:[number,number];left:number;top:number};
    private viewId='';

    /** Observe scalar presentation changes without fetching geometry during map movement. */
    constructor(public readonly tools:DrawingToolsService,public readonly documents:DrawingDocumentsService,private readonly cdr:ChangeDetectorRef) {
        this.subscriptions.add(tools.helpers.changed.subscribe(()=>this.update()));
        this.subscriptions.add(tools.changed.subscribe(()=>this.update()));
        this.subscriptions.add(tools.helpers.focusRequested.subscribe(({key,field})=>{this.focusPending=key;this.focusField=field;this.schedule();}));
        this.update();
    }

    /** Only actual element-size changes trigger overlap placement; motion simply follows anchors. */
    ngAfterViewInit():void {
        this.observer=new ResizeObserver(entries=>{
            for(const entry of entries) {
                const element=entry.target as HTMLElement,card=this.cards.find(item=>item.key===element.dataset['helperKey']);
                const rect=element.getBoundingClientRect();
                if(card&&Math.abs(card.height-rect.height)>1){card.height=rect.height;this.layoutChanged=true;}
            }
            this.schedule();
        });
        this.subscriptions.add(this.surfaces.changes.subscribe(()=>this.observe()));
        this.observe();
    }

    /** Reconcile keyed surfaces, preserving form DOM and stable offsets across live updates. */
    private update():void {
        if(this.viewId!==this.tools.viewId){this.endDrag(undefined,true);this.cards=[];this.viewId=this.tools.viewId;}
        const previous=new Map(this.cards.map(card=>[card.key,card]));
        this.cards=this.tools.helpers.helpers.map(helper=>{
            const card=previous.get(helper.key)??this.card(helper.key);
            card.helper=helper;return card;
        });
        if(this.tools.annotationPrompt)this.cards.push(previous.get('pending-annotation')??this.card('pending-annotation'));
        if(this.dragging&&!this.cards.includes(this.dragging.card))this.endDrag();
        if(this.cards.length!==previous.size)this.layoutChanged=true;
        this.cdr.markForCheck();this.schedule();
    }

    /** Create only the minimal map-overlay presentation state. */
    private card(key:string):HelperCard {
        if(key==='pending-annotation')this.focusPending=key;
        return {key,left:8,top:8,width:330,height:180,outside:false,offset:0,positioned:false};
    }

    /** A later pointer choice wins over an outstanding asynchronous focus request. */
    @HostListener('document:pointerdown') pointerDown():void {this.focusPending='';}

    /** Bind new rendered surfaces and stop retaining removed DOM elements. */
    private observe():void {
        const live=new Set(this.surfaces.map(ref=>ref.nativeElement));
        // The workspace can initialize before the main bar; resolve it when helpers render.
        this.mainbar??=document.querySelector<HTMLElement>('.main-bar')??undefined;
        this.footer??=document.querySelector<HTMLElement>('.coordinates-container')??undefined;
        if(live.size&&this.mainbar)live.add(this.mainbar);
        if(live.size&&this.footer)live.add(this.footer);
        const navigation=this.navigation?.nativeElement??document.querySelector<HTMLElement>('.helper-navigation');
        if(navigation)live.add(navigation);
        for(const element of this.observed)if(!live.has(element)){this.observer?.unobserve(element);this.observed.delete(element);}
        for(const element of live)if(!this.observed.has(element)){this.observed.add(element);this.observer?.observe(element);}
        this.schedule();
    }

    /** Coalesce projection and clean field refresh to one frame for the complete helper host. */
    private schedule():void {
        if(this.frame!==undefined)return;
        this.frame=requestAnimationFrame(()=>{this.frame=undefined;this.layout();});
    }

    /** Use bounded preferred offsets, keeping other cards stable during a handle drag. */
    private layout():void {
        const bounds=this.tools.viewBounds;if(!bounds)return;
        const top=Math.max(this.mainbar?.getBoundingClientRect().bottom??40,bounds.top);
        this.navLeft=bounds.left+8;this.navTop=top+8;
        // Reserve actual navigation height so enlarged text cannot cover a card heading.
        const contentTop=this.cards.length>1?this.navTop+(this.navigation?.nativeElement.getBoundingClientRect().height??32)+8:top+8;
        const footer=this.footer?.getBoundingClientRect();
        const bottom=footer?.height&&footer.left<bounds.right&&footer.right>bounds.left?Math.min(bounds.bottom,footer.top):bounds.bottom;
        const signature=[bounds.left,bounds.top,bounds.width,bounds.height,contentTop,bottom].join(',');
        this.layoutChanged=this.layoutChanged||signature!==this.lastBounds;this.lastBounds=signature;
        this.maxHeight=Math.max(100,Math.min(420,bottom-contentTop-8));
        const occupied:DOMRect[]=[];
        const dock=document.querySelector<HTMLElement>('.drawing-dock')?.getBoundingClientRect();
        if(dock)occupied.push(dock);
        for(const card of this.cards) {
            const target=card.helper?.target,live=this.tools.helpers.provisional;
            let position=target&&live&&live.mapId===target.mapId&&live.objectId===target.objectId&&
                (target.path===live.path||card.helper?.rows[0]?.targets.some(handle=>handle.path===target.path&&handle.coordinatePath===live.path))?
                live.position:card.helper?.anchor??this.tools.points[0];
            if(position&&target&&live&&live.mapId===target.mapId&&live.objectId===target.objectId&&
                card.helper?.rows[0]?.fields.some(field=>field.path===target.path&&field.altitudePeers?.includes(live.path+'/2')))
                position=[position[0],position[1],live.position[2]??0];
            const anchor=position&&this.tools.projectHelper(position);card.anchor=anchor;
            card.width=Math.max(140,Math.min(336,bounds.width-16));card.outside=!anchor;
            const clamp=(left:number,top:number)=>({left:Math.max(bounds.left+8,Math.min(bounds.right-card.width-8,left)),
                top:Math.max(contentTop,Math.min(bottom-Math.min(this.maxHeight,card.height)-8,top))});
            if(anchor) {
                const offsets=[[18,18],[-card.width-18,18],[18,-card.height-18],[-card.width-18,-card.height-18]];
                if(!card.manualOffset&&(!card.positioned||this.layoutChanged&&!live)) {
                    let best=Infinity;
                    offsets.forEach(([x,y],index)=>{
                        const p=clamp(anchor[0]+x,anchor[1]+y);
                        const score=occupied.reduce((sum,rect)=>sum+Math.max(0,Math.min(p.left+card.width,rect.right)-Math.max(p.left,rect.left))*
                            Math.max(0,Math.min(p.top+card.height,rect.bottom)-Math.max(p.top,rect.top)),0);
                        if(score<best){best=score;card.offset=index;}
                    });
                }
                const [x,y]=card.manualOffset??offsets[card.offset],p=clamp(anchor[0]+x,anchor[1]+y);
                card.left=p.left;card.top=p.top;
                card.leader=[anchor[0],anchor[1],Math.max(card.left,Math.min(card.left+card.width,anchor[0])),Math.max(card.top,Math.min(card.top+card.height,anchor[1]))].join(' ');
            } else {
                const p=clamp(card.positioned?card.left:bounds.right-card.width-8,card.positioned?card.top:bounds.top+48);
                card.left=p.left;card.top=p.top;card.leader=undefined;
            }
            card.positioned=true;
            occupied.push(new DOMRect(card.left,card.top,card.width,Math.min(card.height,this.maxHeight)));
        }
        this.layoutChanged=false;this.cdr.markForCheck();
        if(this.focusPending&&document.querySelector('[aria-modal="true"]')?.getClientRects().length)this.focusPending='';
        if(this.focusPending) {
            const surface=this.surfaces?.find(ref=>ref.nativeElement.dataset['helperKey']===this.focusPending)?.nativeElement;
            if(surface&&!this.cards.find(card=>card.key===this.focusPending)?.helper?.loading) {
                const key=this.focusPending;this.focusPending='';
                const field=(this.focusField?surface.querySelector<HTMLElement>('input[aria-label="'+this.focusField+'"]'):undefined)??surface.querySelector<HTMLElement>('input:not(:disabled)')??surface;
                field.focus({preventScroll:true});
                if(field!==surface)field.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
                this.focusField=undefined;this.focused=key;this.cdr.markForCheck();
            }
        }
    }

    /** Header movement affects only this card's offset, never its geometry or form draft. */
    beginDrag(event:PointerEvent,card:HelperCard):void {
        if((event.target as HTMLElement).closest('button,input,textarea')||
            !this.dragController.begin(event,event.currentTarget as HTMLElement,card))return;
        this.focusPending='';this.activate(card);
        this.dragging={card,offset:card.manualOffset,left:card.left,top:card.top};
        (event.currentTarget as HTMLElement).focus({preventScroll:true});
    }
    drag(event:PointerEvent):void {
        const position=this.dragController.move(event);
        if(position&&this.dragging)this.place(this.dragging.card,position.left,position.top);
    }
    /** Cancellation restores the chosen offset; releasing capture must not recursively cancel it. */
    endDrag(event?:PointerEvent,cancel=false):void {
        const drag=this.dragging;
        if(!this.dragController.finish(event))return;
        this.dragging=undefined;
        if(cancel&&drag){drag.card.manualOffset=drag.offset;drag.card.left=drag.left;drag.card.top=drag.top;}
        this.schedule();
    }
    private place(card:HelperCard,left:number,top:number):void {
        card.manualOffset=card.anchor?[left-card.anchor[0],top-card.anchor[1]]:[left-card.left,top-card.top];
        card.left=left;card.top=top;this.schedule();
    }
    /** Alt+arrows move the focused header without commandeering keys in its controls. */
    moveWithKeyboard(event:KeyboardEvent,card:HelperCard):void {
        if(event.target!==event.currentTarget||!event.altKey||!event.key.startsWith('Arrow'))return;
        event.preventDefault();event.stopPropagation();const step=event.shiftKey?40:10;
        this.place(card,card.left+(event.key==='ArrowRight'?step:event.key==='ArrowLeft'?-step:0),
            card.top+(event.key==='ArrowDown'?step:event.key==='ArrowUp'?-step:0));
    }

    /** Raise and focus a chosen helper without collapsing or moving any other surface. */
    activate(card:HelperCard):void {
        this.focused=card.key;
        if(card.helper)this.tools.helpers.focus(card.helper);
        this.cdr.markForCheck();
    }

    /** Stable insertion order makes overlapped helpers reachable without a window-management UI. */
    cycle(delta:number):void {
        if(!this.cards.length)return;
        const index=Math.max(0,this.cards.findIndex(card=>card.key===this.focused));
        const card=this.cards[(index+delta+this.cards.length)%this.cards.length];
        this.activate(card);this.focusPending=card.key;this.schedule();
    }

    /** Escape is local to this nonmodal surface and leaves accepted geometry and selection intact. */
    key(event:KeyboardEvent,card:HelperCard):void {
        if(event.defaultPrevented||event.isComposing||event.key!=='Escape')return;
        event.preventDefault();event.stopPropagation();if(this.dragging)this.endDrag(undefined,true);else this.close(card);
    }

    /** Pending creation discards its placeholder; existing helpers only discard unapplied fields. */
    close(card:HelperCard):void {
        if(card.helper)this.tools.helpers.dismiss(card.key);else this.tools.cancelGesture();
        this.tools.focusView();
    }

    /** Fit uses the same bounded object action as the tray rather than separate camera mathematics. */
    center(card:HelperCard):void {
        const target=card.helper?.target;
        if(target)void this.tools.fitObject(target.mapId,target.objectId).catch(error=>this.documents.notify('fit',String(error)));
    }

    /** Byte validation matches accepted annotation helpers and the native annotation boundary. */
    get annotationError():string {return new TextEncoder().encode(this.tools.annotation).length>4096?'A label supports at most 4,096 UTF-8 bytes.':'';}
    /** Add and Enter both publish exactly one new annotation. */
    addAnnotation():void {
        if(!this.annotationError&&this.tools.annotation.trim()){this.tools.completeAnnotation(this.tools.annotation);this.tools.focusView();}
    }

    /** Frame, observers and subscriptions belong to this UI lifetime, not the document catalog. */
    ngOnDestroy():void {
        this.endDrag();
        this.subscriptions.unsubscribe();this.observer?.disconnect();this.observed.clear();
        if(this.frame!==undefined)cancelAnimationFrame(this.frame);
    }
}
