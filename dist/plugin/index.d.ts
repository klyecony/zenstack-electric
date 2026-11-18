export { TXID_HEADER } from '../core/txid.js';
/**
 * ZenStack plugin that reports the Postgres transaction id of every create,
 * update and delete. It reads the id inside the mutation's own transaction, so
 * a client can wait until Electric has delivered exactly that transaction.
 *
 * Install it per request on the client that serves your API, and put the id
 * where the browser can read it:
 *
 * ```ts
 * const db = client.$setAuth(user).$use(electricTxid((txid) => res.setHeader(TXID_HEADER, String(txid))))
 * ```
 *
 * A request that runs several mutations in one transaction reports the same id
 * for each of them. It has nothing to do with access; the policies decide that.
 */
export declare function electricTxid(onTxid: (txid: number) => void): import("@zenstackhq/orm").RuntimePlugin<import("@zenstackhq/schema").SchemaDef, {}, {}, {}>;
//# sourceMappingURL=index.d.ts.map