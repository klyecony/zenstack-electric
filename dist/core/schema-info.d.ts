import type { FieldDef, ModelDef, SchemaDef } from '@zenstackhq/schema';
/** A table, possibly schema-qualified. */
export type TableRef = {
    schema?: string;
    name: string;
};
/** A plain column of a table. */
export type Column = {
    model: string;
    field: string;
    column: string;
    type: string;
    nullable: boolean;
    /** scalar list (`String[]`) */
    array: boolean;
    /**
     * Set for enum columns: member name -> database value. Electric only compares
     * enums after a cast to text, so these columns are emitted as `"col"::text`.
     */
    enumValues?: Record<string, string>;
};
/**
 * One step from a table to a related table, expressed as
 * `(local...) IN (SELECT remote... FROM table ...)`.
 */
export type Hop = {
    /** relation field on the source model (for messages) */
    field: string;
    fromModel: string;
    /** target model; undefined for the join table of an implicit many-to-many relation */
    toModel?: string;
    table: TableRef;
    /** columns on the source table */
    local: string[];
    /** columns on the target table, same order as `local` */
    remote: string[];
    /** some local column can be NULL */
    localNullable: boolean;
    /** some remote column can be NULL */
    remoteNullable: boolean;
    /** the source table holds the foreign key */
    owned: boolean;
    /** to-one only: the related row can be missing (optional FK, or FK held by the other side) */
    canBeMissing: boolean;
    toMany: boolean;
};
/** A column reached through zero or more to-one relations. */
export type ColumnPath = Column & {
    hops: Hop[];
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
export declare function columnInfo(schema: SchemaDef, model: string, field: string): Column;
/**
 * Resolves a relation field into hops: one hop for to-one and one-to-many
 * relations, two hops (through the join table) for implicit many-to-many.
 */
export declare function resolveRelation(schema: SchemaDef, model: string, field: string): Hop[];
/**
 * From a polymorphic sub model's table to the table of one of its base models.
 * Both hold the same id, and the base row always exists.
 */
export declare function baseHop(schema: SchemaDef, model: string, base: string): Hop;
/** The base models of `model`, nearest first. */
export declare function ancestors(schema: SchemaDef, model: string): string[];
/** Direct and indirect sub models of `model`, each with its direct base. */
export declare function descendants(schema: SchemaDef, model: string): {
    model: string;
    base: string;
}[];
/** The discriminator column of a delegate model and the value that marks rows of `sub`. */
export declare function discriminator(schema: SchemaDef, base: string, sub: string): {
    column: Column;
    value: string;
};
/**
 * Resolves `a.b.c` starting at `model` into to-one hops and a final column.
 * A path that ends in a relation means that relation's id, as in ZenStack.
 */
export declare function resolvePath(schema: SchemaDef, model: string, members: readonly string[]): ColumnPath;
/** Hops for the relation chain `a.b.c`, where every member is a relation. */
export declare function resolveChain(schema: SchemaDef, model: string, members: readonly string[]): {
    hops: Hop[];
    model: string;
};
export declare function quoteIdent(name: string): string;
export declare function quoteTable(table: TableRef): string;
/** The `table` value Electric expects: `schema.table` or `table`. */
export declare function electricTableName(table: TableRef): string;
//# sourceMappingURL=schema-info.d.ts.map