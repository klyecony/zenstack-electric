/**
 * Response header carrying the Postgres transaction id of a write, as the
 * 32-bit `xid` Electric reports. Set with `electricTxid` on the server, read by
 * the TanStack DB adapter.
 */
export const TXID_HEADER = 'electric-txid';
//# sourceMappingURL=txid.js.map