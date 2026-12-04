import {Injectable} from '@angular/core';
import {z} from 'zod';

const STORAGE_PREFIX = 'drawingDocumentData:';
const ACTIVE_KEY = 'drawingActiveDocument';
const position = z.tuple([z.number().finite(), z.number().finite(), z.number().finite()]);
const storedDrawingSchema = z.strictObject({
    schemaVersion: z.literal(3),
    mapId: z.string().regex(/^drawing-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    name: z.string(), source: z.string(), saved: z.boolean(),
    draft: z.string().optional(), baseline: z.string().optional(), implicit: z.boolean().optional(),
    pendingObject: z.object({
        mode: z.enum(['polyline','distance','area','angle','pen','point','polygon','ellipse','annotation']),
        color: z.string(), identity: z.string(),
        authoring: z.object({version: z.literal(2), kind: z.string(), points: z.array(position).max(10000)}).passthrough(),
        placement: z.object({mode: z.enum(['height','map']), height: z.number().finite()}).optional()
    }).optional()
});

/** One canonical source and optional current recovery state; no collection ownership. */
export type StoredDrawingDocument = z.infer<typeof storedDrawingSchema>;

/** Browser-local atomic document writes with best-effort stale-writer detection. */
@Injectable({providedIn: 'root'})
export class DrawingStorageService {
    private readonly observed = new Map<string, string | null>();

    /** Retain unsupported records untouched, and isolate failures from other local sources. */
    load(): {documents: StoredDrawingDocument[]; errors: string[]} {
        const documents: StoredDrawingDocument[] = [], errors: string[] = [], storage = window.localStorage;
        this.observed.clear();
        for (let index = 0; index < storage.length; ++index) {
            const key = storage.key(index);
            if (key?.startsWith('drawingCollectionData:')) {
                errors.push('An unsupported drawing collection was retained in browser storage: ' + key);
                continue;
            }
            if (!key?.startsWith(STORAGE_PREFIX)) continue;
            try {
                const value = storage.getItem(key);
                if (value === null) continue;
                const record = storedDrawingSchema.parse(JSON.parse(value));
                if (key !== STORAGE_PREFIX + record.mapId) throw new Error('Invalid document identity.');
                this.observed.set(record.mapId, value); documents.push(record);
            } catch {
                errors.push('A saved drawing has an invalid or unsupported format. Its browser copy was retained: ' + key);
            }
        }
        return {documents, errors};
    }

    /** Save one complete validated envelope; failed writes keep the previous browser copy. */
    save(document: StoredDrawingDocument): void {
        const value = JSON.stringify(storedDrawingSchema.parse(document));
        this.checkRevision(document.mapId);
        if (value !== this.observed.get(document.mapId)) window.localStorage.setItem(STORAGE_PREFIX + document.mapId, value);
        this.observed.set(document.mapId, value);
    }

    /** Remove persisted data before the live datasource can be retired. */
    remove(mapId: string): void {
        this.checkRevision(mapId);
        window.localStorage.removeItem(STORAGE_PREFIX + mapId);
        this.observed.set(mapId, null);
        if (this.activeId === mapId) this.activeId = '';
    }

    get activeId(): string { return window.localStorage.getItem(ACTIVE_KEY) ?? ''; }
    set activeId(value: string) {
        if (value) window.localStorage.setItem(ACTIVE_KEY, value);
        else window.localStorage.removeItem(ACTIVE_KEY);
    }

    /** localStorage cannot make this comparison and the following write transactional across tabs. */
    private checkRevision(mapId: string): void {
        if (window.localStorage.getItem(STORAGE_PREFIX + mapId) !== (this.observed.get(mapId) ?? null)) {
            throw new Error('The browser copy changed in another tab. Export this draft before reloading.');
        }
    }
}
