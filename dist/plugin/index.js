import { definePlugin } from '@zenstackhq/orm';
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
export function electricTxid(onTxid) {
    return definePlugin({
        id: 'electric-txid',
        onEntityMutation: {
            $all: {
                runAfterMutationWithinTransaction: true,
                async afterEntityMutation({ client }) {
                    // through the query builder: the policy plugin rejects raw SQL
                    const { txid } = await client.$qb
                        .selectNoFrom((eb) => eb.cast(eb.fn('pg_current_xact_id'), 'text').as('txid'))
                        .executeTakeFirstOrThrow();
                    // Electric reports the 32-bit xid, without the epoch of the 64-bit xid8
                    onTxid(Number(BigInt.asUintN(32, BigInt(txid))));
                },
            },
        },
    });
}
//# sourceMappingURL=index.js.map