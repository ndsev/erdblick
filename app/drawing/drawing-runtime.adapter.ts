import type {DrawingSource} from "../../build/libs/core/erdblick-core";
import {coreLib, normalizeWasmException, uint8ArrayFromWasm} from "../integrations/wasm.adapter";
import type {DrawingOperation, DrawingReply, DrawingSummary} from "./drawing.model";

/** One worker heap's document owners; document and preview workers never share a queue. */
export class DrawingRuntime {
    private readonly sources = new Map<string, {native: DrawingSource; revision: number; bom: boolean; transient: boolean; preparedBom?: boolean}>();

    /** Execute an ordered operation; native import failure retains the previous accepted model. */
    execute(operation: DrawingOperation): DrawingReply {
        if (operation.type === 'format') {
            const reply: DrawingReply = JSON.parse(coreLib.drawingFormatJson(operation.text));
            if (operation.text.startsWith('\ufeff') && !reply.text!.startsWith('\ufeff')) reply.text='\ufeff'+reply.text;
            return reply;
        }
        if (operation.type === "ordinary") return {text: coreLib.drawingToOrdinary(operation.text)};
        if (operation.type === "convert-coordinates") return {text: coreLib.drawingCoordinatesToGeoJson(operation.text)};
        if (operation.type === 'normalize') {
            const native = new coreLib.DrawingSource('drawing-normalize');
            try {
                native.replace(operation.text);
                return {text: (operation.text.startsWith('\ufeff') ? '\ufeff' : '') + native.source()};
            } finally { native.delete(); }
        }
        const mapId = operation.mapId;
        if (operation.type === "remove") {
            this.sources.get(mapId)?.native.delete();
            this.sources.delete(mapId);
            return {};
        }
        if (operation.type === "create") {
            if (this.sources.has(mapId)) throw new Error("Drawing source already exists.");
            const native: DrawingSource = new coreLib.DrawingSource(mapId);
            try {
                const summary: DrawingSummary = JSON.parse(operation.checkpoint
                    ? native.restore(operation.text, operation.checkpoint) : native.replace(operation.text));
                this.sources.set(mapId, {native, revision: summary.revision, bom: operation.text.startsWith('\ufeff'), transient: !!operation.transient});
                return {
                    summary, text: (operation.text.startsWith('\ufeff') ? '\ufeff' : '') + native.source(), checkpoint: native.checkpoint(),
                    schema: uint8ArrayFromWasm(out => native.schema(out))!,
                    dictionary: uint8ArrayFromWasm(out => native.dictionary(out))!
                };
            } catch (error) {
                native.delete();
                throw error;
            }
        }
        const entry = this.sources.get(mapId);
        if (!entry) throw new Error("This local document is no longer available.");
        const native = entry.native;
        if (operation.type === 'export') {
            if (operation.revision !== entry.revision) throw new Error('Document changed during export; retry.');
            return {text: (entry.bom ? '\ufeff' : '') + native.exportGeoJson(operation.completeGeometry), revision: entry.revision};
        }
        if (operation.type === 'preview') {
            if (!entry.transient) throw new Error('Preview updates require a transient drawing source.');
            const reply: DrawingReply = JSON.parse(native.preview(operation.text));
            entry.revision = reply.summary!.revision;
            const filters = this.filter(native, operation.filters);
            return {...reply, filters, dictionary: uint8ArrayFromWasm(out => native.dictionary(out))!};
        }
        if (operation.type === "prepare") {
            native.stage(JSON.stringify(operation.operation));
            entry.preparedBom = operation.operation.type === 'replace' ? operation.operation.text.startsWith('\ufeff') : entry.bom;
            return {revision: entry.revision};
        }
        if (operation.type === "cancel") { native.cancelStage(); entry.preparedBom = undefined; return {revision: entry.revision}; }
        if (operation.type === "object") return {object: JSON.parse(native.object(operation.id, operation.measurementBasis ?? "physical")), revision: entry.revision};
        if (operation.type === "branch") {
            const result=JSON.parse(native.branch(JSON.stringify(operation.request)));
            return operation.request.controls ? {controls:result,revision:entry.revision} : {branch:result,revision:entry.revision};
        }
        if (operation.type === "rows") return {rows: JSON.parse(native.rows(operation.offset, operation.count)), revision: entry.revision};
        if (operation.type === "filter" || operation.type === "snapshot") {
            const bytes = uint8ArrayFromWasm(out => operation.type === "filter"
                ? native.filter(JSON.stringify(operation.request), out)
                : native.snapshot(JSON.stringify(operation.ids), out));
            if (!bytes) throw new Error("Could not serialize the local model.");
            return {bytes, dictionary: uint8ArrayFromWasm(out => native.dictionary(out))!, revision: entry.revision};
        }
        const serialized = operation.type === "commit" ? native.commitStage() : operation.type === "objects" ? native.editObjects(JSON.stringify(operation.request)) : operation.type === "tool" ? native.replace(coreLib.drawingToolGeoJson(operation.text, operation.preview)) :
            operation.type === "replace" ? native.replace(operation.text) :
            operation.type === "description" ? native.editDescription(operation.id, operation.description) :
            operation.type === "append" ? native.append(operation.longitude, operation.latitude, operation.description) :
            native.join(JSON.stringify(operation.ids));
        const summary: DrawingSummary = JSON.parse(serialized);
        entry.revision = summary.revision;
        if (operation.type === 'replace') entry.bom = operation.text.startsWith('\ufeff');
        if (operation.type === 'commit') { entry.bom = entry.preparedBom ?? entry.bom; entry.preparedBom = undefined; }
        let text = native.source();
        // Embind's UTF-8 decoder consumes a leading BOM. Structured native edits preserve it,
        // so restore that known source prefix at the JS string boundary, without reformatting text.
        if (entry.bom && !text.startsWith('\ufeff')) text = '\ufeff' + text;
        const filters = operation.type === 'commit' ? this.filter(native, operation.filters) : undefined;
        return {summary, text, checkpoint: native.checkpoint(), filters,
            dictionary: uint8ArrayFromWasm(out => native.dictionary(out))!};
    }

    /** Produce current subscription bytes in the mutation reply, without another worker exchange.
     * A bad style/filter must not turn an already committed document into a failed mutation. */
    private filter(native: DrawingSource, requests?: Record<string, unknown>[]): DrawingReply['filters'] {
        return requests?.map(request => {
            try {
                const bytes = uint8ArrayFromWasm(out => native.filter(JSON.stringify(request), out));
                if (!bytes) throw new Error('Could not serialize the local model.');
                return {bytes};
            } catch (error) { return {error: normalizeWasmException(error).message}; }
        });
    }

    /** Release every native wrapper before retiring this worker or preview lane. */
    destroy(): void {
        for (const entry of this.sources.values()) entry.native.delete();
        this.sources.clear();
    }
}
