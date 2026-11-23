import type { SchemaDef } from '@zenstackhq/schema';
import { type ModelReport } from '../core/read-access.js';
export type ElectricHandlerOptions = {
    /** The generated ZenStack schema (`schema.ts`). */
    schema: SchemaDef;
    /**
     * Returns the current user as ZenStack's `auth()` sees it, or null/undefined
     * when nobody is signed in. Policies may use any field of it.
     */
    getAuth: (request: Request) => unknown | Promise<unknown>;
    /**
     * Fields of `auth()` that `getAuth` never returns, e.g. `['agent']` when
     * apps acting for a user never read shapes. Rules that only apply with them
     * set drop out, so they need not be translatable (see `CompilerOptions`).
     */
    absentAuthFields?: readonly string[];
    /** Electric base URL. Default: `ELECTRIC_URL`. `/v1/shape` is appended when missing. */
    electricUrl?: string;
    /** Electric secret. Default: `ELECTRIC_SECRET`. */
    electricSecret?: string;
    /** Called once at startup with models that cannot be synced. Default: console.warn. */
    onUnreadableModels?: (models: Extract<ModelReport, {
        readable: false;
    }>[]) => void;
    /** Custom fetch, e.g. for tests. */
    fetch?: typeof fetch;
};
/**
 * Shape route in front of Electric, as a web-standard handler.
 *
 * The client sends only `model`, optional `part` (see `shapeParts`), optional
 * `select` (comma-separated fields) and optional `filter` (JSON, see
 * `ShapeWhere`), plus Electric's protocol parameters. Table, columns, row
 * filter and secret are always set here, from the schema and the user's
 * policies.
 */
export declare function electricHandler(options: ElectricHandlerOptions): (request: Request) => Promise<Response>;
//# sourceMappingURL=index.d.ts.map