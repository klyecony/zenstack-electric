import type { GetModels, SchemaDef } from '@zenstackhq/schema';
import { type CollectionConfig } from '@tanstack/db';
import type { ElectricClient, Select, SelectedRow, ShapeOptionsArgs } from '../client/index.js';
export { TXID_HEADER } from '../core/txid.js';
export type CollectionOptionsConfig = {
    /**
     * URL of ZenStack's RPC API (the route of `RPCApiHandler`). A relative URL is
     * resolved against the URL of the shape route. Default: `/api/model`.
     */
    modelUrl?: string;
};
/** Options for `createCollection`, for the rows of one model. */
export type SyncedCollectionOptions<Row extends object> = CollectionConfig<Row, string>;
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
export declare function createCollectionOptions<S extends SchemaDef>(electric: ElectricClient<S>, config?: CollectionOptionsConfig): <M extends GetModels<S>, const Sel extends Select<S, M> | undefined = undefined>(model: M, shape?: ShapeOptionsArgs<S, M, Sel>) => SyncedCollectionOptions<SelectedRow<S, M, Sel>>;
//# sourceMappingURL=index.d.ts.map