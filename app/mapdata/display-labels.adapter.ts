import {coreLib} from "../integrations/wasm.adapter";
import type {DisplayLabelRule, DisplayLabelTarget, DisplayLabelResolution} from "./display-labels.model";

/** Evaluates one batch through mapget's shared matcher, without touching catalog identity. */
export function resolveDisplayLabels(rules: readonly DisplayLabelRule[], targets: DisplayLabelTarget[]): DisplayLabelResolution {
    if (!rules.length) return {labels: targets.map(() => null), matches: []};
    const result = JSON.parse(coreLib.resolveDisplayLabels(JSON.stringify(rules), JSON.stringify(targets)));
    return {labels: [], matches: [], ...result};
}
