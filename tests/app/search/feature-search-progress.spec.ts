/**
 * Search completion follows currently requested output partitions and their
 * decoded rows. Historical backend emissions must not turn viewport movement,
 * retransmission or style replacement into a permanently unfinished search.
 */
import "@angular/compiler";
import {describe, expect, it, vi} from "vitest";
import {Subject} from "rxjs";
import {AppModule} from "../../../app/app.module";
import {FilterTileState} from "../../../app/mapdata/filter-tile-state.model";
import {StyledMapgetLayer} from "../../../app/mapdata/styled-mapget-layer.presentation";
import {SearchService} from "../../../app/search/search.service";
import {SearchResults} from "../../../app/search/search-results.model";
import {SearchResultDensityIndex} from "../../../app/search/search-result-density.visualization";

void AppModule;

type Contribution = Parameters<SearchService["valueSummariesForContribution"]>[0];
type Presentation = Parameters<SearchService["handleSearchStyledLayerEvent"]>[0];

/** Build one received, empty result partition without involving native decoding. */
function receivedPartition(id: number): {state: FilterTileState; contribution: Contribution} {
    const key = `Features:map:Road:${id}`;
    const state = new FilterTileState("map", "Road", {kind: "tile", id}, key, 1);
    state.status = "ready";
    state.backendPending = false;
    state.deliveredGeneration = 1;
    state.subsetBlob = new Uint8Array([id]);
    return {
        state,
        contribution: {
            refresh: 0, sourceTileKey: key, sourceMapId: "map", sourceLayerId: "Road",
            sourceTileId: id, requestOrder: id, resultCount: 0, resultChannelOrdinal: 0,
            resultFields: [], results: [], diagnostics: null, layerBlob: state.subsetBlob,
            valueSummary: null, points: []
        }
    };
}

/** Supply only the owners used by completion, keeping transport counters independent. */
function progressFixture(count = 2) {
    const service = Object.create(SearchService.prototype) as SearchService;
    const partitions = Array.from({length: count}, (_, index) => receivedPartition(index));
    const results = new SearchResults(new SearchResultDensityIndex());
    Object.assign(results, {complete: false, backendComplete: true,
        progressTotal: count, progressDone: count,
        progressByRequestKey: new Map(),
        searchResultTilesBySourceKey: new Map(partitions.map(({state, contribution}) =>
            [state.mapTileKey, contribution]))
    });
    const session = {id: "search", definition: {searchStyleRules: []}, paused: false, results} as unknown as Parameters<SearchService["updateSessionCompletion"]>[0];
    const presentation = {
        sessionId: session.id,
        styledLayer: Object.assign(Object.create(StyledMapgetLayer.prototype), {
            filterRef: {generation: 1, filterId: "current"},
            events: new Subject(),
            tileStates: new Map(partitions.map(({state}) => [state.partitionKey, state]))
        })
    } as Presentation;
    const pendingRebuilds = new Set<string>();
    Object.defineProperties(service, {
        loggedExecutionDiagnostics: {value: new WeakMap()},
        searchPresentations: {value: new Map([["current", presentation]])},
        pendingResultDataRebuildSessionIds: {value: pendingRebuilds}
    });
    const update = () => {
        service["updateSearchResultIngressProgress"](session);
        service["updateSessionCompletion"](session);
    };
    return {service, session, presentation, partitions, pendingRebuilds, update};
}

describe("Search result ingress completion", () => {
    it("finishes backend and ingress progress when spatial exclusion is the only result", () => {
        const {service, session, presentation, partitions} = progressFixture(1);
        Object.defineProperties(service, {
            getInternalSession: {value: () => session},
            progress: {value: {next: vi.fn()}},
            updateDiagnosticsForCompletedSearch: {value: vi.fn()}
        });
        const {state} = partitions[0];
        state.markPending(1);
        state.subsetBlob = null;
        session.results.searchResultTilesBySourceKey.clear();
        service["applySearchCoverageSnapshot"](session.id);
        expect(session.results).toMatchObject({progressDone: 0, resultTileIngressDone: 0, complete: false});

        presentation.styledLayer.events.subscribe(event => service["handleSearchStyledLayerEvent"](presentation, event));
        presentation.styledLayer["acceptStatus"]({type: "mapget.filter.status", filterId: "current", generation: 1,
            state: "Success", outputTilesEmitted: 0, excludedPartitions: [state.partition]});
        expect(state.outputRejected).toBe(true);
        expect(session.results).toMatchObject({progressDone: 1, resultTileIngressDone: 1, complete: true});
        expect(session.results.searchResultTilesBySourceKey.size).toBe(0);
    });

    it("keeps a completed window from overwriting whole-viewport progress or the installed match count", () => {
        const {service, session, presentation, partitions} = progressFixture(3);
        Object.defineProperties(service, {
            getInternalSession: {value: () => session},
            progress: {value: {next: vi.fn()}},
            updateDiagnosticsForCompletedSearch: {value: vi.fn()}
        });
        partitions[1].state.markPending(1);
        partitions[2].state.markPending(1);
        session.results.totalFeatureCount = 8;
        service["applySearchCoverageSnapshot"](session.id);
        service["applyFilterSearchStatus"](presentation, {
            type: "mapget.filter.status", filterId: "current", generation: 1, state: "Success",
            outputTilesRequested: 1, outputTilesEmitted: 1, entriesEmitted: 2
        });
        expect(session.results.progressByRequestKey.get("current\n1")?.terminal).toBe(true);
        expect(session.results).toMatchObject({progressDone: 1, progressTotal: 3, totalFeatureCount: 8, complete: false});
        for (const {state} of partitions.slice(1)) {
            state.fail(1, "Unavailable", true);
            session.results.searchResultTilesBySourceKey.delete(state.mapTileKey);
        }
        service["handleSearchStyledLayerEvent"](presentation, {type: "error", message: "Unavailable"});
        expect(session.results).toMatchObject({progressDone: 3, resultTileIngressDone: 3, complete: true});
    });

    it("records a headless search's source warnings and errors once per run", () => {
        const {service, session, presentation, partitions} = progressFixture(1);
        Object.defineProperties(service, {
            getInternalSession: {value: () => session},
            progress: {value: {next: vi.fn()}},
            searchRunCounter: {value: 0, writable: true},
            updateDiagnosticsForCompletedSearch: {value: vi.fn()}
        });
        session.definition = {paused: false} as typeof session.definition;
        const state = partitions[0].state;
        state.subsetBlob = null;
        state.warnings = ['Partial source data'];
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            for (let i = 0; i < 2; i++) {
                service['handleSearchStyledLayerEvent'](presentation, {type: 'tile-ready', state});
                service['handleSearchStyledLayerEvent'](presentation, {type: 'error', message: 'Search failed'});
            }
            expect(warn).toHaveBeenCalledOnce();
            expect(error).toHaveBeenCalledOnce();
            service['resetServerSearchProgress'](session, 2);
            service['handleSearchStyledLayerEvent'](presentation, {type: 'tile-ready', state});
            service['handleSearchStyledLayerEvent'](presentation, {type: 'error', message: 'Search failed'});
            expect(warn).toHaveBeenCalledTimes(2);
            expect(error).toHaveBeenCalledTimes(2);
        } finally {warn.mockRestore(); error.mockRestore();}
    });

    it("finishes sixteen current outputs despite twenty historical emissions", () => {
        const {service, session, update} = progressFixture(16);
        session.results.progressByRequestKey.set("current\n1", {
            tilesQueued: 16, tilesSearched: 16, chunksEmitted: 20,
            chunksReported: true, matches: 6, terminal: true
        });
        session.results.progressByRequestKey.set("old\n1", {
            tilesQueued: 4, tilesSearched: 4, chunksEmitted: 4,
            chunksReported: true, matches: 0, terminal: true
        });
        update();
        expect([session.results.resultTileIngressDone, session.results.resultTileIngressTotal]).toEqual([16, 16]);
        expect(session.results.complete).toBe(true);
        expect(session.results.canSummarizeSessionValues()).toBe(true);

        session.results.clearFilterSearchProgress("old");
        expect([...session.results.progressByRequestKey.keys()]).toEqual(["current\n1"]);
        expect(session.results.resultTileIngressTotal).toBe(16);
    });

    it("does not let terminal backend status hide a missing output", () => {
        const {session, partitions, update} = progressFixture();
        const missing = partitions[1];
        session.results.searchResultTilesBySourceKey.delete(missing.state.mapTileKey);
        update();
        expect([session.results.resultTileIngressDone, session.results.resultTileIngressTotal]).toEqual([1, 2]);
        expect(session.results.complete).toBe(false);

        session.results.searchResultTilesBySourceKey.set(missing.state.mapTileKey, missing.contribution);
        update();
        expect(session.results.complete).toBe(true);
    });

    it("waits for a replacement's current bytes and every result row", () => {
        const {session, partitions, update} = progressFixture(1);
        const {state, contribution} = partitions[0];
        state.markPending(1);
        update();
        expect(session.results.resultTileIngressDone).toBe(0);

        state.backendPending = false;
        state.subsetBlob = new Uint8Array([99]);
        update();
        expect(session.results.complete).toBe(false); // Retained rows still belong to the old bytes.

        contribution.layerBlob = state.subsetBlob;
        contribution.resultCount = 2;
        contribution.results.push(Object.create(null));
        update();
        expect(session.results.complete).toBe(false);
        contribution.results.push(Object.create(null));
        update();
        expect(session.results.complete).toBe(true);
    });

    it("drops off-screen outputs from the completion target even while old rows are retained", () => {
        const {session, presentation, partitions, update} = progressFixture();
        presentation.styledLayer.tileStates.delete(partitions[1].state.partitionKey);
        update();
        expect(session.results.searchResultTilesBySourceKey.size).toBe(2);
        expect([session.results.resultTileIngressDone, session.results.resultTileIngressTotal]).toEqual([1, 1]);
        expect(session.results.complete).toBe(true);
    });

    it("publishes completion only after a scheduled result-list rebuild", () => {
        const {service, session, pendingRebuilds, update} = progressFixture(1);
        pendingRebuilds.add(session.id);
        session.results.rebuildPending = true;
        update();
        expect(session.results.complete).toBe(false);
        const rebuild = vi.spyOn(session.results, "rebuildSessionResultData");
        const diagnostics = vi.fn();
        Object.defineProperties(service, {
            getInternalSession: {value: () => session},
            updateDiagnosticsForCompletedSearch: {value: diagnostics},
            progress: {value: {next: vi.fn()}}
        });
        service["flushPendingSessionResultDataRebuilds"]();
        expect(rebuild).toHaveBeenCalledOnce();
        expect(session.results.complete).toBe(true);
        expect(diagnostics).toHaveBeenCalledWith(session);
    });
});
