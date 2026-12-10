import {
    describe,
    expect,
    it,
    vi
} from "vitest";

import {
    DeckZIndexExtension
} from "../../../../app/mapview/deck/deck-z-index.extension";

describe("DeckZIndexExtension", () => {
    it("registers a perspective-independent clip-space depth attribute", () => {
        const add = vi.fn();
        const extension = new DeckZIndexExtension();
        Reflect.apply(extension.initializeState, {
            getAttributeManager: () => ({add})
        }, [{}]);
        const shaders = extension.getShaders() as {
            modules: Array<{inject: Record<string, string>}>;
        };

        expect(add).toHaveBeenCalledWith({
            zIndexOffsets: expect.objectContaining({
                size: 1,
                stepMode: "dynamic",
                accessor: "getZIndexOffset"
            })
        });
        expect(shaders.modules[0].inject["vs:DECKGL_FILTER_GL_POSITION"])
            .toContain("position.z -= zIndexOffsets * position.w");
    });
});
