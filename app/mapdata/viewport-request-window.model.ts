import type { FilterSubscriptionRef } from "./filter-subscription.model";
import { partitionKey, type PartitionId } from "./partition.model";

/** One pending incarnation of a partition. Removing and re-adding the same ID changes its token. */
export interface WindowOutput {
    readonly partition: PartitionId;
    readonly token: number;
}

/** One wire request group. Its position identifies its status in the server response. */
export interface WindowGroup {
    readonly ref: FilterSubscriptionRef;
    readonly generation: number;
    readonly outputs: ReadonlyMap<string, WindowOutput>;
}

export interface ViewportWindowSnapshot {
    readonly groups: readonly WindowGroup[];
    readonly count: number;
    readonly lastAdmittedRef?: string;
    /** A removed and re-added output needs another turn after its withdrawal is acknowledged. */
    readonly refillAfterWithdrawal: boolean;
    /** Notify presentation owners only if their coverage is still the one that was sent. */
    readonly owners: ReadonlyMap<FilterSubscriptionRef, number>;
}

interface WindowOffer {
    readonly id: number;
    readonly snapshot: ViewportWindowSnapshot;
}

interface BuildingGroup extends WindowGroup {
    readonly outputs: Map<string, WindowOutput>;
    hasPriorities: boolean;
    hasRoots: boolean;
}

/**
 * Account for one atomic replacement as entries are selected. Each group pays
 * for its definition once. Subsequent outputs pay a comma and their expanded
 * identity. Priority and root arrays contribute their JSON key on first use.
 */
class WindowBuilder {
    readonly groups: BuildingGroup[] = [];
    count = 0;
    private bytes = 0;
    private readonly shared = new Map<FilterSubscriptionRef, BuildingGroup>();
    private readonly membership = new Map<FilterSubscriptionRef, Set<string>>();

    constructor(private readonly budget: number) {}

    contains(ref: FilterSubscriptionRef, key: string): boolean {
        return this.membership.get(ref)?.has(key) ?? false;
    }

    /** Skip this identity on subsequent turns, including when deliberately withdrawn. */
    reserve(ref: FilterSubscriptionRef, key: string): void {
        let keys = this.membership.get(ref);
        if (!keys) {
            keys = new Set();
            this.membership.set(ref, keys);
        }
        keys.add(key);
    }

    /** An intrinsically oversized output is terminal. A full window leaves it pending for a later turn. */
    add(ref: FilterSubscriptionRef, output: WindowOutput, separate: boolean): "added" | "skipped" | "full" {
        const key = partitionKey(output.partition);
        if (ref.pendingToken(key) !== output.token || this.contains(ref, key)) return "skipped";
        const header = ref.requestHeaderBytes();
        if (header >= this.budget) {
            ref.failAllPending("The filter definition exceeds the interactive request window.");
            return "skipped";
        }
        let group = separate ? undefined : this.shared.get(ref);
        const entry = ref.requestEntryBytes(output.partition, this.budget);
        const contents = entry.partition + entry.priorities + entry.roots;
        const priorityKey = ',"priorityPartitions":[]'.length;
        const rootsKey = ',"roots":[]'.length;
        const alone = header + contents + (entry.priorities ? priorityKey : 0) + (entry.roots ? rootsKey : 0);
        if (alone > this.budget) {
            ref.failPending([output], "This partition and its exact roots exceed the interactive request window.");
            return "skipped";
        }
        const cost = contents +
            (group ? 1 + ref.repeatedIdentityBytes() : header + (this.groups.length ? 1 : 0)) +
            (entry.priorities ? (group?.hasPriorities ? 1 : priorityKey) : 0) +
            (entry.roots ? (group?.hasRoots ? 1 : rootsKey) : 0);
        if (this.bytes + cost > this.budget) return "full";

        if (!group) {
            group = {ref, generation: ref.generation, outputs: new Map(), hasPriorities: false, hasRoots: false};
            this.groups.push(group);
            if (!separate) this.shared.set(ref, group);
        }
        this.reserve(ref, key);
        group.outputs.set(key, output);
        group.hasPriorities ||= entry.priorities > 0;
        group.hasRoots ||= entry.roots > 0;
        this.bytes += cost;
        ++this.count;
        return "added";
    }
}

/**
 * Mapget atomically replaces its pending output set. Keep live overlaps in each
 * replacement and divide newly vacant slots among subscriptions, one output
 * per turn. The full viewport and its original priorities stay with the refs.
 */
export class ViewportRequestWindow {
    applied?: WindowOffer;
    offered?: WindowOffer;
    private lastServedRef?: string;
    private singles = new WeakMap<FilterSubscriptionRef, Map<string, number>>();

    /**
     * A mixed terminal group does not identify which subsets are still in the pull queue.
     * Ask for status per remaining partition on the next replacement, retaining backend work.
     */
    isolate(group: WindowGroup): void {
        const tokens = this.singles.get(group.ref) ?? new Map<string, number>();
        for (const [key, output] of group.outputs) {
            if (group.ref.pendingToken(key) === output.token) tokens.set(key, output.token);
        }
        this.singles.set(group.ref, tokens);
    }

    /** A fresh server session has no previous window, even if its viewport is identical. */
    reset(): void {
        this.lastServedRef = undefined;
        this.applied = undefined;
        this.offered = undefined;
        this.singles = new WeakMap();
    }

    /** Only an admission response for this offer may replace the known server snapshot. */
    acknowledge(id: number | undefined): WindowOffer | undefined {
        if (!this.offered || (id !== undefined && this.offered.id !== id)) return undefined;
        this.lastServedRef = this.offered.snapshot.lastAdmittedRef;
        this.applied = this.offered;
        this.offered = undefined;
        return this.applied;
    }

    /** Rejecting an offer leaves the previous window eligible to deliver and drain. */
    reject(id: number | undefined): ViewportWindowSnapshot | undefined {
        if (!this.offered || id !== this.offered.id) return undefined;
        const {snapshot} = this.offered;
        this.offered = undefined;
        return snapshot;
    }

    /** An indivisible rejected output has had its turn even though mapget kept the old window. */
    noteTerminalRejection(ref: FilterSubscriptionRef): void {
        this.lastServedRef = ref.filterId;
    }

    /** A subset can arrive on the parallel pull before its WebSocket acknowledgement. */
    contains(ref: FilterSubscriptionRef, key: string, token: number): boolean {
        return [this.applied, this.offered].some(offer =>
            offer?.snapshot.groups.some(group => group.ref === ref && group.generation === ref.generation &&
                group.outputs.get(key)?.token === token));
    }

    /** Count admitted outputs still awaiting installation, including payloads already queued by mapget. */
    pendingInWindow(snapshot = this.applied?.snapshot): number {
        let pending = 0;
        for (const group of snapshot?.groups ?? []) {
            if (group.ref.generation !== group.generation) continue;
            for (const [key, output] of group.outputs) {
                if (group.ref.pendingToken(key) === output.token) ++pending;
            }
        }
        return pending;
    }

    /**
     * Decide when installations warrant another replacement for an unchanged viewport.
     * Use the size that fit on the wire, since definitions and roots can fill the byte
     * budget before the partition limit. The final window can drain without restating it.
     */
    refillTiming(): "wait" | "quiet" | "now" {
        const snapshot = this.applied?.snapshot;
        if (this.offered || !snapshot?.count) return "wait";
        const remaining = this.pendingInWindow(snapshot);
        if (remaining === 0) return "now";

        const settled = snapshot.count - remaining;
        if (settled < Math.ceil(snapshot.count / 8)) return "wait";
        let totalPending = 0;
        for (const ref of snapshot.owners.keys()) {
            totalPending += ref.pendingPartitionCount;
            if (totalPending > remaining) {
                return settled >= Math.ceil(snapshot.count / 2) ? "now" : "quiet";
            }
        }
        return "wait";
    }

    /** Withdrawal is unconditional, even when a now-obsolete offer has not yet been acknowledged. */
    canWithdrawOffer(): boolean {
        return !!this.offered?.snapshot.count &&
            this.pendingInWindow(this.offered.snapshot) === 0 && this.pendingInWindow() === 0;
    }

    /**
     * Preserve in-flight output identities, then visit pending iterators round-robin.
     * Selection stops before building the full viewport's JSON. A candidate that
     * only fits in a fresh window waits for the retained outputs to drain.
     */
    select(refs: readonly FilterSubscriptionRef[], maxPartitions: number, byteBudget: number): ViewportWindowSnapshot {
        const builder = new WindowBuilder(byteBudget);
        const owners = new Map(refs.map(ref => [ref, ref.demandRevision]));
        for (const ref of refs) {
            const tokens = this.singles.get(ref);
            if (tokens) {
                for (const [key, token] of tokens) {
                    if (ref.pendingToken(key) !== token) tokens.delete(key);
                }
            }
        }
        const add = (ref: FilterSubscriptionRef, output: WindowOutput) => {
            const separate = this.singles.get(ref)?.get(partitionKey(output.partition)) === output.token;
            return builder.add(ref, output, separate);
        };
        let refillAfterWithdrawal = false;
        for (const group of this.applied?.snapshot.groups ?? []) {
            if (group.ref.generation !== group.generation) continue;
            for (const [key, output] of group.outputs) {
                const token = group.ref.pendingToken(key);
                if (token === undefined) continue;
                if (token !== output.token) {
                    // Tokens are browser-local. If demand left and returned between
                    // sends, mapget would keep the old handoff even if we discarded
                    // its payload. Omit just this key for one accepted replacement.
                    builder.reserve(group.ref, key);
                    refillAfterWithdrawal = true;
                } else if (builder.count < maxPartitions) {
                    add(group.ref, output);
                }
            }
        }

        let lastAdmittedRef = this.lastServedRef;
        const start = refs.findIndex(ref => ref.filterId === lastAdmittedRef) + 1;
        const ordered = [...refs.slice(start), ...refs.slice(0, start)];
        const turns = ordered.filter(ref => ref.pendingPartitionCount).map(ref => ({ref, pending: ref.pendingOutputs()}));
        let turn = 0;
        while (turns.length && builder.count < maxPartitions) {
            const {ref, pending} = turns[turn];
            let next = pending.next();
            while (!next.done && builder.contains(ref, partitionKey(next.value))) next = pending.next();
            if (next.done) {
                turns.splice(turn, 1);
            } else {
                const token = ref.pendingToken(partitionKey(next.value));
                if (token !== undefined) {
                    const result = add(ref, {partition: next.value, token});
                    if (result === "full") break;
                    if (result === "added") lastAdmittedRef = ref.filterId;
                }
                ++turn;
            }
            if (turn >= turns.length) turn = 0;
        }
        return {groups: builder.groups, count: builder.count, lastAdmittedRef, owners, refillAfterWithdrawal};
    }
}
