import {applySourceChanges} from './editor-source.util';
import {EditorState, Extension, StateEffect, Transaction} from '@codemirror/state';
import {history, isolateHistory, undo, redo, undoDepth, redoDepth} from '@codemirror/commands';
import {Injectable} from '@angular/core';
import {BehaviorSubject, Observable, Subject} from 'rxjs';

/** Enumerates the editor modes supported by the shared code editor wrapper. */
export type EditorLanguage = 'yaml' | 'json' | 'text';

/** Describes the initial state for one shared editor session. */
export interface EditorSessionConfig {
    id: string;
    source: string;
    readOnly?: boolean;
    styleCompletions?: boolean;
    language?: EditorLanguage;
    preserveLineEndings?: boolean;
    extensions?: Extension[];
}

/** Line-oriented navigation target for one shared editor session. */
export interface EditorRevealLocation {
    line: number;
    column?: number;
    length?: number;
}

/** Internal editor navigation request with an id so stale pending requests can be ignored. */
export interface EditorRevealRequest extends EditorRevealLocation {
    sessionId: string;
    requestId: number;
}

/** Represents a live shared editor session with reactive source and save channels. */
export interface EditorSession {
    id: string;
    source$: BehaviorSubject<string>;
    saveRequested$: Subject<void>;
    language: EditorLanguage;
    readOnly: boolean;
    styleCompletions: boolean;
    preserveLineEndings: boolean;
    extensions: Extension[];
}

@Injectable()
/**
 * Owns transient editor sessions so multiple dialogs can share the same CodeMirror wrapper
 * without each dialog managing editor state itself.
 */
export class EditorService {

    private readonly states = new Map<string, EditorState>();
    private readonly sessions = new Map<string, EditorSession>();
    private readonly pendingRevealRequests = new Map<string, EditorRevealRequest>();
    private nextRevealRequestId = 0;
    readonly sessionChanged$ = new Subject<string>();
    readonly readOnlyChanged$ = new Subject<string>();
    readonly revealRequested$ = new Subject<EditorRevealRequest>();

    /** Creates or replaces an editor session and broadcasts that the session set changed. */
    createSession(config: EditorSessionConfig): EditorSession {
        const existingSession = this.sessions.get(config.id);
        if (existingSession) {
            this.disposeSession(existingSession);
        }

        const session: EditorSession = {
            id: config.id,
            source$: new BehaviorSubject<string>(config.source),
            saveRequested$: new Subject<void>(),
            language: config.language ?? 'yaml',
            styleCompletions: config.styleCompletions ?? false,
            preserveLineEndings: config.preserveLineEndings ?? false,
            extensions: config.extensions ?? [],
            readOnly: config.readOnly ?? false
        };
        this.sessions.set(session.id, session);
        this.states.set(session.id, EditorState.create({doc: config.source, extensions: [history(), ...session.extensions]}));
        this.sessionChanged$.next(session.id);
        return session;
    }

    /** Returns whether an editor session with the given id currently exists. */
    hasSession(id: string): boolean {
        return this.sessions.has(id);
    }

    /** Looks up one active editor session by id. */
    getSession(id: string): EditorSession | undefined {
        return this.sessions.get(id);
    }

    /** Returns the current source text for one editor session. */
    getSessionSource(id: string): string {
        return this.sessions.get(id)?.source$.getValue() ?? '';
    }

    /** Updates server capabilities without replacing the document's editing history. */
    setReadOnly(id: string, readOnly: boolean): void {
        const session = this.sessions.get(id);
        if (!session || session.readOnly === readOnly) return;
        session.readOnly = readOnly;
        this.readOnlyChanged$.next(id);
    }

    /** Update an existing session, including read-only UI sessions; unchanged text is ignored. */
    updateSessionSource(id: string, source: string, effects: StateEffect<unknown>[] = [], addToHistory = true): void {
        const session = this.sessions.get(id);
        if (!session) {
            return;
        }
        if (session.source$.getValue() === source && !effects.length) {
            return;
        }
        const state = this.states.get(id);
        if (state && (!state.doc.eq(state.toText(source)) || effects.length)) {
            const before = state.doc.toString(), after = state.toText(source).toString();
            let from = 0, suffix = 0;
            while (from < before.length && from < after.length && before[from] === after[from]) ++from;
            while (suffix < before.length-from && suffix < after.length-from && before[before.length-suffix-1] === after[after.length-suffix-1]) ++suffix;
            this.states.set(id, state.update({changes: {from, to: before.length-suffix, insert: after.slice(from, after.length-suffix)}, effects, annotations: [isolateHistory.of('full'), Transaction.addToHistory.of(addToHistory)]}).state);
        }
        session.source$.next(source);
    }

    /** Retain the same CodeMirror history while a document moves between Quick, tray and raw editor. */
    attachState(id: string, extensions: Extension[]): EditorState {
        const state = this.states.get(id) ?? EditorState.create();
        const configured = state.update({effects: StateEffect.reconfigure.of([...extensions, ...(this.sessions.get(id)?.extensions ?? [])])}).state;
        this.states.set(id, configured); return configured;
    }
    detachState(id: string): void {
        const state = this.states.get(id);
        if (state) this.states.set(id, state.update({effects: StateEffect.reconfigure.of([history(), ...(this.sessions.get(id)?.extensions ?? [])])}).state);
    }
    /** Report history availability from the retained editor state for non-editor surfaces. */
    canHistory(id: string, direction: 'undo' | 'redo'): boolean {
        const state = this.states.get(id);
        return !!state && (direction === 'undo' ? undoDepth(state) : redoDepth(state)) > 0;
    }
    editorState(id: string): EditorState | undefined { return this.states.get(id); }
    acceptState(id: string, state: EditorState, source: string): void {
        this.states.set(id, state); this.updateSessionSource(id, source);
    }
    history(id: string, direction: 'undo' | 'redo'): boolean {
        const state = this.states.get(id), session = this.sessions.get(id);
        if (!state || !session || session.readOnly) return false;
        return (direction === 'undo' ? undo : redo)({state, dispatch: transaction => {
            this.states.set(id, transaction.state); session.source$.next(session.preserveLineEndings ? applySourceChanges(session.source$.value, transaction.changes) : transaction.state.doc.toString());
        }});
    }

    /** Emits a save request for the given editor session. */
    requestSave(id: string): void {
        const session = this.sessions.get(id);
        session?.saveRequested$.next();
    }

    /** Exposes the save-request stream for one active editor session. */
    onSaveRequested(id: string): Observable<void> | undefined {
        return this.sessions.get(id)?.saveRequested$.asObservable();
    }

    /** Requests focus, scroll, and line highlighting for an active or soon-to-exist editor. */
    revealLocation(id: string, location: EditorRevealLocation): void {
        const line = Number.isFinite(location.line) ? Math.max(1, Math.floor(location.line)) : 1;
        const column = location.column !== undefined && Number.isFinite(location.column)
            ? Math.max(1, Math.floor(location.column))
            : undefined;
        const length = location.length !== undefined && Number.isFinite(location.length)
            ? Math.max(1, Math.floor(location.length))
            : undefined;
        const request: EditorRevealRequest = {
            sessionId: id,
            requestId: ++this.nextRevealRequestId,
            line,
            column,
            length
        };
        this.pendingRevealRequests.set(id, request);
        this.revealRequested$.next(request);
    }

    /** Returns and clears the latest pending reveal request for one session. */
    consumePendingRevealRequest(id: string): EditorRevealRequest | undefined {
        const request = this.pendingRevealRequests.get(id);
        if (request) {
            this.pendingRevealRequests.delete(id);
        }
        return request;
    }

    /** Clears a pending reveal request after it was applied from the live event stream. */
    clearPendingRevealRequest(id: string, requestId: number): void {
        const request = this.pendingRevealRequests.get(id);
        if (request?.requestId === requestId) {
            this.pendingRevealRequests.delete(id);
        }
    }

    /** Close an existing session and its pending reveal; an unknown session is a no-op. */
    closeSession(id: string): void {
        const session = this.sessions.get(id);
        if (!session) {
            return;
        }
        this.disposeSession(session);
        this.sessions.delete(id); this.states.delete(id);
        this.pendingRevealRequests.delete(id);
        this.sessionChanged$.next(id);
    }

    /** Completes the reactive resources owned by one editor session. */
    private disposeSession(session: EditorSession): void {
        session.saveRequested$.complete();
        session.source$.complete();
    }
}
