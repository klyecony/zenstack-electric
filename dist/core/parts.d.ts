import type { SchemaDef } from '@zenstackhq/schema';
/**
 * A model is read as one or more shapes ("parts"), because an Electric shape
 * is one table with one row filter:
 *
 * - `root`  – the model's own table. Its rows decide which rows exist.
 * - `base`  – the table of a base model (`Video extends Asset`): the inherited fields.
 * - `sub`   – the table of a sub model, when a base model is read: that sub model's fields.
 * - `field` – one field with a field-level read policy, which can hide the value per row.
 *
 * Every part is filtered by the policy of the model whose table it reads,
 * exactly like ZenStack filters each side of its joins. The parts are joined
 * on the id by `mergeParts`.
 */
export type PartKind = 'root' | 'base' | 'sub' | 'field';
export type ShapePartInfo = {
    /** unique within the model: the table's model name, or `Model.field` for a field part */
    name: string;
    kind: PartKind;
    /** model whose table this part reads */
    model: string;
    /** id fields; every part delivers them */
    key: string[];
    /** fields this part delivers besides the key */
    fields: string[];
    /** those of `fields` that are scalar lists; ZenStack reads a missing list as `[]`, never as `null` */
    lists: string[];
    /** name of a part that must have a row for this one to count */
    requires?: string;
    /**
     * What the fields are for a row this part has nothing for: `null` (inherited
     * and protected fields), or left out (fields of a sub model the row is not,
     * or may not be read as).
     */
    whenMissing: 'null' | 'absent';
};
/** A row as ZenStack would return it: list fields that are NULL in the database become `[]`. */
export declare function withEmptyLists<Row extends Record<string, unknown>>(part: ShapePartInfo, row: Row): Row;
/**
 * The parts `model` is read as. With `select`, only the parts that deliver a
 * selected field (and the parts those depend on) are returned.
 */
export declare function shapeParts(schema: SchemaDef, model: string, select?: readonly string[]): ShapePartInfo[];
/**
 * Joins the rows of all parts on the id.
 * `rows[i]` are the rows of `parts[i]`, with field names as keys.
 */
export declare function mergeParts(parts: readonly ShapePartInfo[], rows: readonly (readonly Record<string, unknown>[])[]): Record<string, unknown>[];
//# sourceMappingURL=parts.d.ts.map