/** Serialize acquisition, preserving clicks/releases while replacing obsolete hover work. */
export class DrawingPointerQueue {
    private epoch=0;
    private running=false;
    private accepted:Job[]=[];
    private hover?:Job;

    request<T>(run:()=>Promise<T>,accepted=false):Promise<T|undefined>{
        return new Promise<T|undefined>((resolve,reject)=>{
            const epoch=this.epoch;
            const job:Job={cancel:()=>resolve(undefined),run:async()=>{
                try{const value=await run();resolve(epoch===this.epoch?value:undefined);}
                catch(error){if(epoch===this.epoch)reject(error);else resolve(undefined);}
            }};
            if(accepted)this.accepted.push(job);
            else{this.hover?.cancel();this.hover=job;}
            void this.pump();
        });
    }
    cancel():void{
        ++this.epoch;this.hover?.cancel();this.hover=undefined;
        for(const job of this.accepted)job.cancel();this.accepted=[];
    }
    private async pump():Promise<void>{
        if(this.running)return;
        this.running=true;
        try{
            while(this.accepted.length||this.hover){
                const job=this.accepted.shift()??this.hover!;
                if(job===this.hover)this.hover=undefined;
                await job.run();
            }
        }finally{this.running=false;}
    }
}
interface Job {run():Promise<void>;cancel():void;}
