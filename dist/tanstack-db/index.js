import { createCollection } from '@tanstack/db';
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import { mergeParts } from '../core/parts.js';
import { TXID_HEADER } from '../core/txid.js';
export { TXID_HEADER } from '../core/txid.js';
/**
 * TanStack DB collections for ZenStack models, read through Electric and
 * written through ZenStack's API:
 *
 * ```ts
 * const synced = createCollectionOptions(electric)
 *
 * export const taskCollection = createCollection(synced('Task'))
 * export const teamCollection = createCollection(synced('User', { select: { name: true } }))
 * ```
 *
 * `collection.insert/update/delete` show up at once. They are sent as one
 * ZenStack transaction per TanStack DB transaction and count as saved once
 * Electric has delivered that transaction. When the policies reject a write,
 * TanStack DB rolls it back.
 *
 * The server has to answer writes with the transaction id in the
 * `electric-txid` header: install `electricTxid` from `zenstack-electric/plugin`.
 */
export function createCollectionOptions(electric, config = {}) {
    const { schema } = electric;
    /** Every collection made here, by collection id. One transaction can touch several. */
    const registry = new Map();
    const send = rpcTransaction(electric, config.modelUrl ?? '/api/model');
    /** ZenStack's unique `where` of a row; compound keys as `{ a_b: { a, b } }`. */
    function whereOf(model, row) {
        const fields = schema.models[model].idFields;
        const [only] = fields;
        if (only !== undefined && fields.length === 1)
            return { [only]: row[only] };
        return { [fields.join('_')]: Object.fromEntries(fields.map((f) => [f, row[f]])) };
    }
    /**
     * The fields of a row ZenStack takes as data. The discriminator of a
     * polymorphic model (`kind`) is part of every row, but ZenStack sets it
     * itself and rejects it in a write.
     */
    function dataOf(model, row) {
        const fields = schema.models[model].fields;
        return Object.fromEntries(Object.entries(plain(row)).filter(([name]) => !fields[name]?.isDiscriminator));
    }
    /** The operation of a mutation; null for an update that changes nothing (Electric would deliver nothing). */
    function operationOf(model, m) {
        switch (m.type) {
            case 'insert':
                return { model, op: 'create', args: { data: dataOf(model, m.modified) } };
            case 'update': {
                const data = dataOf(model, m.changes);
                return Object.keys(data).length > 0 ? { model, op: 'update', args: { where: whereOf(model, m.original), data } } : null;
            }
            default:
                return { model, op: 'delete', args: { where: whereOf(model, m.original) } };
        }
    }
    // Writes go out one after the other, in the order they were made. Otherwise
    // deleting a row can overtake the insert that is still on its way, and fail.
    let queue = Promise.resolve();
    function inOrder(run) {
        const result = queue.then(run, run);
        queue = result.catch(() => undefined);
        return result;
    }
    const persist = async ({ transaction }) => {
        const operations = [];
        const written = new Map();
        for (const m of transaction.mutations) {
            const synced = registry.get(m.collection.id);
            if (!synced)
                throw new Error(`zenstack-electric: collection "${m.collection.id}" was not made with this createCollectionOptions`);
            const operation = operationOf(synced.model, m);
            if (!operation)
                continue;
            operations.push(operation);
            written.set(m.collection.id, [...(written.get(m.collection.id) ?? []), m]);
        }
        if (operations.length === 0)
            return;
        const deliveries = [...written].map(([id, mutations]) => registry.get(id).watch(mutations));
        let txid;
        try {
            txid = await inOrder(() => send(operations));
        }
        catch (error) {
            for (const delivery of deliveries)
                delivery.cancel();
            throw error;
        }
        await Promise.all(deliveries.map((delivery) => delivery.arrived(txid)));
    };
    /**
     * The options of one collection: id, key (from the `@id` fields), shapes and
     * write handlers. `select` and `where` narrow what is synced; each variant
     * is a collection of its own.
     *
     * A model that is read as several shapes (polymorphic models, fields with a
     * read policy of their own) is still one collection: its rows are the shapes'
     * rows joined on the id, as ZenStack's `findMany` returns them.
     */
    return function collectionOptions(model, shape) {
        const id = shape ? `${model}:${JSON.stringify(shape)}` : model;
        const parts = electric.shapeOptions(model, shape);
        const [root, ...others] = parts;
        if (!root)
            throw new Error(`zenstack-electric: no shape for "${model}"`);
        const getKey = (row) => root.key.map((f) => String(row[f])).join('|');
        const handlers = { onInsert: persist, onUpdate: persist, onDelete: persist };
        if (others.length === 0) {
            registry.set(id, {
                model,
                watch: ([m]) => ({ arrived: (txid) => m.collection.utils.awaitTxId(txid), cancel: () => { } }),
            });
            return electricCollectionOptions({ id, getKey, shapeOptions: root.options, ...handlers });
        }
        const merged = mergedCollection(id, parts, getKey);
        registry.set(id, { model, watch: merged.watch });
        return { id, getKey, sync: merged.sync, ...handlers };
    };
}
/**
 * One collection over several shapes: every part is an Electric collection of
 * its own, and this collection holds their rows joined on the id. It follows
 * the parts row by row, so a change costs one lookup per part.
 */
function mergedCollection(id, parts, getKey) {
    const sources = parts.map((part) => createCollection(electricCollectionOptions({ id: `${id}#${part.name}`, getKey, shapeOptions: part.options })));
    /** The row with this key as the parts have it right now. */
    const rowOf = (key) => mergeParts(parts, sources.map((source) => {
        const row = source.get(key);
        return row ? [plain(row)] : [];
    }))[0];
    /** Brings the rows with these keys up to date; set while the collection syncs. */
    let refresh;
    /** Told about every change of a part, after it is applied: the part's index and the keys. */
    const observers = new Set();
    const sync = {
        // a merged row is always written whole
        rowUpdateMode: 'full',
        sync: ({ begin, write, commit, markReady }) => {
            const current = new Map();
            let ready = false;
            let stopped = false;
            const apply = (keys) => {
                if (!ready || stopped)
                    return;
                const writes = [];
                for (const key of new Set(keys)) {
                    const before = current.get(key);
                    const now = rowOf(key);
                    if (now && !before)
                        writes.push({ type: 'insert', value: now });
                    else if (now && before && !sameRow(before, now))
                        writes.push({ type: 'update', value: now });
                    else if (!now && before)
                        writes.push({ type: 'delete', value: before });
                    else
                        continue;
                    if (now)
                        current.set(key, now);
                    else
                        current.delete(key);
                }
                if (writes.length === 0)
                    return;
                begin();
                for (const message of writes)
                    write(message);
                commit();
            };
            // with the initial state: a subscription is only told about the end of rows it has seen
            const subscriptions = sources.map((source, part) => source.subscribeChanges((changes) => {
                const keys = changes.map((c) => String(c.key));
                apply(keys);
                for (const observe of observers)
                    observe(part, keys);
            }, { includeInitialState: true }));
            refresh = apply;
            void Promise.all(sources.map((source) => source.preload())).then(() => {
                if (stopped)
                    return;
                ready = true;
                // the root part decides which rows exist
                apply(sources[0].keys());
                markReady();
            });
            return () => {
                stopped = true;
                refresh = undefined;
                for (const subscription of subscriptions)
                    subscription.unsubscribe();
                // the parts belong to this collection alone: stop their streams with it
                for (const source of sources)
                    void source.cleanup();
            };
        },
    };
    /** Watches a part for changes of these rows, from now on. */
    function changesOf(part, keys) {
        const open = new Set(keys);
        let done;
        const observe = (changed, changedKeys) => {
            if (changed !== part)
                return;
            for (const key of changedKeys)
                open.delete(key);
            if (open.size === 0)
                done?.();
        };
        observers.add(observe);
        return {
            /** Resolves when every row has changed, or after `ms`. */
            seen: (ms) => new Promise((resolve) => {
                if (open.size === 0)
                    return resolve();
                const timer = setTimeout(resolve, ms);
                done = () => {
                    clearTimeout(timer);
                    resolve();
                };
            }),
            stop: () => void observers.delete(observe),
        };
    }
    /**
     * A shape only reports a transaction that changed one of its rows. So a
     * write is waited for on the parts it changes: an insert on every table of
     * the model, an update on the parts that hold a changed field, a delete on
     * the parts that have the row.
     *
     * The root part must deliver, and so must a part that has the row already.
     * Whether a row enters another part depends on that part's policy, so those
     * are waited for briefly, without failing the write when nothing arrives.
     *
     * A part can report the transaction a moment before it has the row (a row
     * that enters a shape through its policy arrives on its own). So each part
     * is also watched for the change itself.
     */
    const watch = (mutations) => {
        /** per part: the keys the write changes there, and whether they must arrive */
        const expected = new Map();
        const expect = (i, key, must) => {
            const entry = expected.get(i) ?? { keys: new Set(), must: false };
            entry.keys.add(key);
            entry.must ||= must;
            expected.set(i, entry);
        };
        for (const m of mutations) {
            const key = String(m.key);
            const changed = m.type === 'update' ? Object.keys(m.changes) : [];
            parts.forEach((part, i) => {
                const has = sources[i].has(key);
                if (m.type === 'insert') {
                    if (part.kind !== 'sub')
                        expect(i, key, i === 0);
                }
                else if (m.type === 'update') {
                    if (changed.some((f) => part.fields.includes(f) || part.key.includes(f)))
                        expect(i, key, has);
                }
                else if (has || i === 0) {
                    expect(i, key, true);
                }
            });
        }
        const watched = [...expected].map(([i, { keys, must }]) => ({ source: sources[i], must, changes: changesOf(i, keys) }));
        return {
            cancel: () => watched.forEach(({ changes }) => changes.stop()),
            async arrived(txid) {
                try {
                    await Promise.all(watched.map(async ({ source, must, changes }) => {
                        if (must)
                            await source.utils.awaitTxId(txid);
                        else if (!(await source.utils.awaitTxId(txid, MAYBE_MS).catch(() => false)))
                            return;
                        await changes.seen(CHANGE_MS);
                    }));
                }
                finally {
                    watched.forEach(({ changes }) => changes.stop());
                }
                // the handler's end drops the optimistic rows; the synced ones must be there by then
                refresh?.(mutations.map((m) => String(m.key)));
            },
        };
    };
    return { sync, watch };
}
/** How long a part that may not get the row at all is waited for. */
const MAYBE_MS = 3000;
/** How long a part that reported the transaction is given to show the change (it may have none to show). */
const CHANGE_MS = 2000;
/** A row without the `$…` properties TanStack DB adds to the rows it hands out. */
function plain(row) {
    return Object.fromEntries(Object.entries(row).filter(([name]) => !name.startsWith('$')));
}
function sameRow(a, b) {
    const names = Object.keys(a);
    return names.length === Object.keys(b).length && names.every((name) => name in b && sameValue(a[name], b[name]));
}
function sameValue(a, b) {
    if (Object.is(a, b))
        return true;
    if (a instanceof Date && b instanceof Date)
        return a.getTime() === b.getTime();
    // lists and JSON values
    if (typeof a === 'object' && typeof b === 'object' && a !== null && b !== null) {
        return JSON.stringify(a, bigintJson) === JSON.stringify(b, bigintJson);
    }
    return false;
}
function bigintJson(_name, value) {
    return typeof value === 'bigint' ? value.toString() : value;
}
/**
 * Runs the operations as ZenStack's sequential transaction over the RPC API
 * (`$transaction/sequential`); the policies apply as for every call there.
 * `Date` values go out as ISO strings, which ZenStack accepts.
 */
function rpcTransaction(electric, modelUrl) {
    const { url, headers = {}, fetchClient = fetch } = electric.options;
    const endpoint = `${new URL(modelUrl, url).toString().replace(/\/$/, '')}/$transaction/sequential`;
    return async (operations) => {
        const sent = await Promise.all(Object.entries(headers).map(async ([name, value]) => [name, typeof value === 'function' ? await value() : value]));
        const response = await fetchClient(endpoint, {
            method: 'POST',
            headers: { ...Object.fromEntries(sent), 'content-type': 'application/json' },
            body: JSON.stringify(operations),
        });
        if (!response.ok) {
            const body = (await response.json().catch(() => null));
            throw new Error(body?.error?.message ?? `zenstack-electric: the write failed with status ${response.status}`);
        }
        const txid = response.headers.get(TXID_HEADER);
        if (!txid) {
            throw new Error(`zenstack-electric: the write was saved, but the response has no "${TXID_HEADER}" header. ` +
                'Install electricTxid on the server, and expose the header when the API is on another origin.');
        }
        return Number(txid);
    };
}
//# sourceMappingURL=index.js.map