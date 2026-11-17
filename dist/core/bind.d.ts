import type { PolicyCompiler } from './compile.js';
import { type Bound, type ElectricWhere } from './emit.js';
import type { CompiledPolicy } from './ir.js';
/**
 * The row filter for one user: at least one allow rule is TRUE and no deny
 * rule is TRUE. `extra` (a client filter) is AND-ed on top.
 */
export declare function buildWhere(compiler: PolicyCompiler, policy: CompiledPolicy, auth: unknown, extra?: Bound[]): ElectricWhere;
export type { Bound, ElectricWhere, SqlValue } from './emit.js';
export type { Column } from './schema-info.js';
//# sourceMappingURL=bind.d.ts.map