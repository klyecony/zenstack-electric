import type { FieldDef, ModelDef, SchemaDef } from '@zenstackhq/schema';
/** A table, possibly schema-qualified. */
export type TableRef = {
    schema?: string;
    name: string;
};
/** One hop through a to-one relation, expressed as `localColumn IN (SELECT remoteColumn FROM table ...)`. */
export type Hop = {
    /** relation field name on the source model (for messages) */
    field: string;
    fromModel: string;
    toModel: string;
    table: TableRef;
    /** column on the source table */
    localColumn: string;
    /** column on the target table */
    remoteColumn: string;
    /** the source model holds the foreign key */
    owned: boolean;
    /** the related row can be missing (optional FK, or relation owned by the other side) */
    canBeMissing: boolean;
};
/** A column of the model, reached through zero or more to-one relations. */
export type ColumnPath = {
    hops: Hop[];
    model: string;
    field: string;
    column: string;
    type: string;
    nullable: boolean;
};
export declare function requireModel(schema: SchemaDef, model: string): ModelDef;
export declare function requireField(schema: SchemaDef, model: string, field: string): FieldDef;
/** Table of a model, honoring `@@map` and `@@schema` like ZenStack does. */
export declare function tableOf(schema: SchemaDef, model: string): TableRef;
/** Column of a field, honoring `@map`. */
export declare function columnOf(field: FieldDef): string;
/** A field that exists as a plain column in the model's own table. */
export declare function isColumnField(field: FieldDef): boolean;
export declare function hasFieldReadPolicy(field: FieldDef): boolean;
/** Reasons a whole model cannot be served as a shape, regardless of its policies. */
export declare function modelBlocker(schema: SchemaDef, model: string): string | undefined;
/** Resolves one to-one relation hop from `model` through `field`. */
export declare function resolveHop(schema: SchemaDef, model: string, field: string): Hop;
/** Resolves `a.b.c` starting at `model` into relation hops and a final column. */
export declare function resolvePath(schema: SchemaDef, model: string, members: string[]): ColumnPath;
export declare function quoteIdent(name: string): string;
export declare function quoteTable(table: TableRef): string;
/** The `table` value Electric expects: `schema.table` or `table`. */
export declare function electricTableName(table: TableRef): string;
//# sourceMappingURL=schema-info.d.ts.map