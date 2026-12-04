import {StateEffect, StateField} from '@codemirror/state';
import {invertedEffects} from '@codemirror/commands';
import type {DrawingAuthoring, DrawingTool} from './drawing.model';

/** Accepted objects are re-read by stable identity. Only incomplete controls need extra history. */
export interface DrawingInputHistory {
    identity: string;
    mode: DrawingTool;
    pending?: DrawingAuthoring;
}
export const drawingInputEffect = StateEffect.define<DrawingInputHistory | null>();
export const drawingInputState = StateField.define<DrawingInputHistory | null>({
    create: () => null,
    update: (value, transaction) => {
        for (const effect of transaction.effects) if (effect.is(drawingInputEffect)) value = effect.value;
        return value;
    }
});
export const drawingHistory = [drawingInputState, invertedEffects.of(transaction =>
    transaction.effects.some(effect => effect.is(drawingInputEffect))
        ? [drawingInputEffect.of(transaction.startState.field(drawingInputState))] : [])];
