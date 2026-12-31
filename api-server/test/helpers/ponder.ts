/**
 * The indexer has no test runner of its own. This runs its real schema, read API and handlers against tables held in
 * memory, with just the queries that code uses. vitest.config.ts puts this in the place of "ponder"; a test file adds:
 *
 *   vi.mock("ponder:schema", async () => ({ default: await import("../indexer/ponder.schema.js") }));
 *   vi.mock("ponder:api", async () => ({ db: (await import("./helpers/ponder.js")).readDb }));
 */
export type Row = Record<string, unknown>;
type Value = string | number | bigint | boolean | null;
/** One joined row: the table's rows by table name. */
type Joined = Record<string, Row>;
type Predicate = (row: Joined) => boolean;

interface Column {
    table: string;
    name: string;
    primaryKey: boolean;
    fallback?: Value;
}
interface Order {
    column: Column;
    direction: 1 | -1;
}
interface Sql {
    text: string;
    columns: Column[];
}

const TABLE = Symbol("table");
type Table = Record<string, Column> & { [TABLE]: string };

/** Every table's rows. */
const store = new Map<string, Row[]>();
const rowsOf = (table: Table): Row[] => {
    const name = table[TABLE];
    if (!store.has(name)) store.set(name, []);
    return store.get(name)!;
};

export const clearTables = () => store.clear();
/** Adds rows as given; columns left out read as their default, else null. */
export function seed(table: unknown, rows: Row[]): void {
    for (const row of rows) rowsOf(table as Table).push(complete(table as Table, row));
}
export const readTable = (table: unknown): Row[] => rowsOf(table as Table);

function complete(table: Table, row: Row): Row {
    const out: Row = {};
    for (const column of Object.values(table)) out[column.name] = row[column.name] ?? column.fallback ?? null;
    return out;
}

function columnBuilder(): unknown {
    const column: Partial<Column> = { primaryKey: false };
    const builder = {
        column,
        primaryKey: () => ((column.primaryKey = true), builder),
        notNull: () => builder,
        default: (value: Value) => ((column.fallback = value), builder),
    };
    return builder;
}

export const index = () => ({ on: () => ({}) });
export const createConfig = <T>(config: T): T => config;

export const onchainTable = (name: string, columns: (t: unknown) => Record<string, { column: Column }>) => {
    const built = columns(new Proxy({}, { get: () => columnBuilder }));
    const table = { [TABLE]: name } as Table;
    for (const [key, { column }] of Object.entries(built)) table[key] = { ...column, table: name, name: key };
    return table;
};

/** The one SQL expression read per row: how many bits of a hex column are on. */
const isBitCount = (value: unknown): value is Sql => (value as Partial<Sql>).text?.includes("bit_count(") ?? false;
function bitCount({ columns: [column] }: Sql, row: Joined): Value {
    const hex = read(row, column) as string | null;
    return hex && [...hex.slice(2)].reduce((sum, digit) => sum + Number.parseInt(digit, 16).toString(2).replaceAll("0", "").length, 0);
}

const isColumn = (value: unknown): value is Column => typeof value === "object" && value !== null && "primaryKey" in value;
const read = (row: Joined, value: unknown) => (isColumn(value) ? (row[value.table]?.[value.name] as Value) : (value as Value));
const compare = (a: Value, b: Value) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a < b ? -1 : 1);
const known = (a: Value, b: Value) => a !== null && a !== undefined && b !== null && b !== undefined;
const on = (test: (order: number) => boolean) => (a: unknown, b: unknown): Predicate => (row) => {
    const [x, y] = [read(row, a), read(row, b)];
    return known(x, y) && test(compare(x, y));
};

export const eq = on((o) => o === 0);
export const ne = on((o) => o !== 0);
export const gt = on((o) => o > 0);
export const gte = on((o) => o >= 0);
export const lt = on((o) => o < 0);
export const lte = on((o) => o <= 0);
export const between = (column: Column, low: Value, high: Value) => and(gte(column, low), lte(column, high));
export const inArray = (column: Column, values: Value[]): Predicate => (row) => values.includes(read(row, column));
export const isNull = (column: Column): Predicate => (row) => read(row, column) === null;
export const isNotNull = (column: Column): Predicate => (row) => read(row, column) !== null;
export const and = (...all: (Predicate | undefined)[]): Predicate => (row) => all.every((p) => !p || p(row));
export const or = (...any: Predicate[]): Predicate => (row) => any.some((p) => p(row));
export const asc = (column: Column): Order => ({ column, direction: 1 });
export const desc = (column: Column): Order => ({ column, direction: -1 });
export const count = (): Sql => ({ text: "count(*)", columns: [] });
export const sql = (strings: TemplateStringsArray, ...columns: Column[]): Sql => ({ text: strings.join("?"), columns });

function aggregate({ text, columns }: Sql, rows: Joined[]): Value {
    if (text.includes("count(")) return rows.length;
    if (!text.includes("sum(")) throw new Error(`the in-memory tables cannot run: ${text}`);
    if (rows.length === 0) return text.includes("coalesce(") ? "0" : null;
    return rows.reduce((sum, row) => sum + BigInt(read(row, columns[0]) as bigint), 0n).toString();
}

function select(fields?: Record<string, unknown>) {
    let base: Table;
    const joins: { table: Table; condition: Predicate }[] = [];
    let where: Predicate | undefined;
    let groupBy: Column | undefined;
    let orders: Order[] = [];
    let limit = Infinity;
    let offset = 0;

    const run = (): Row[] => {
        let rows: Joined[] = rowsOf(base).map((row) => ({ [base[TABLE]]: row }));
        for (const join of joins) {
            rows = rows.flatMap((left) =>
                rowsOf(join.table).map((row) => ({ ...left, [join.table[TABLE]]: row })).filter(join.condition),
            );
        }
        if (where) rows = rows.filter(where);

        if (fields && Object.values(fields).some((f) => !isColumn(f) && !isBitCount(f) && !(f as object)[TABLE as never])) {
            const groups = new Map<Value, Joined[]>(groupBy ? [] : [[null, rows]]);
            if (groupBy) for (const row of rows) groups.set(read(row, groupBy), [...(groups.get(read(row, groupBy)) ?? []), row]);
            return [...groups.values()].map((group) =>
                Object.fromEntries(
                    Object.entries(fields).map(([key, f]) => [key, isColumn(f) ? read(group[0], f) : aggregate(f as Sql, group)]),
                ),
            );
        }

        // Postgres promises no order between rows an ORDER BY leaves tied, so every page here breaks ties differently.
        if (offset > 0) rows.reverse();
        rows.sort((a, b) => {
            for (const { column, direction } of orders) {
                const order = compare(read(a, column), read(b, column)) * direction;
                if (order !== 0) return order;
            }
            return 0;
        });
        return rows.slice(offset, offset + limit).map((row) =>
            fields
                ? Object.fromEntries(
                      Object.entries(fields).map(([key, f]) => [
                          key,
                          isColumn(f) ? read(row, f) : isBitCount(f) ? bitCount(f, row) : { ...row[(f as Table)[TABLE]] },
                      ]),
                  )
                : { ...row[base[TABLE]] },
        );
    };

    const query = {
        from: (table: Table) => ((base = table), query),
        innerJoin: (table: Table, condition: Predicate) => (joins.push({ table, condition }), query),
        where: (condition?: Predicate) => ((where = condition), query),
        groupBy: (column: Column) => ((groupBy = column), query),
        orderBy: (...by: (Order | Column)[]) => (
            (orders = by.map((o) => (isColumn(o) ? { column: o, direction: 1 } : o))), query
        ),
        limit: (n: number) => ((limit = n), query),
        // Like drizzle: a falsy offset leaves the clause out, anything Postgres would refuse is an error.
        offset: (n: number) => {
            if (n && (!Number.isInteger(n) || n < 0)) throw new Error(`invalid OFFSET ${n}`);
            offset = n || 0;
            return query;
        },
        then: (resolve: (rows: Row[]) => unknown, reject: (err: unknown) => unknown) =>
            Promise.resolve().then(run).then(resolve, reject),
    };
    return query;
}

/** `db` from "ponder:api". */
export const readDb = { select };

const matches = (key: Row) => (row: Row) => Object.entries(key).every(([name, value]) => row[name] === value);
const keyOf = (table: Table, row: Row): Row =>
    Object.fromEntries(Object.values(table).filter((c) => c.primaryKey).map((c) => [c.name, row[c.name]]));
type Patch = Row | ((row: Row) => Row);
const apply = (row: Row, patch: Patch) => Object.assign(row, typeof patch === "function" ? patch(row) : patch);

/** `context.db` in an indexing handler. */
export const writeDb = {
    sql: { select },
    find: async (table: Table, key: Row) => {
        const row = rowsOf(table).find(matches(key));
        return row ? { ...row } : null;
    },
    insert: (table: Table) => ({
        values: (values: Row) => {
            const existing = () => rowsOf(table).find(matches(keyOf(table, values)));
            const add = () => void rowsOf(table).push(complete(table, values));
            return {
                onConflictDoNothing: async () => void (existing() ?? add()),
                onConflictDoUpdate: async (patch: Patch) => {
                    const row = existing();
                    if (row) apply(row, patch);
                    else add();
                },
                then: (resolve: () => unknown, reject: (err: unknown) => unknown) =>
                    Promise.resolve()
                        .then(() => {
                            if (existing()) throw new Error(`duplicate key in ${table[TABLE]}`);
                            add();
                        })
                        .then(resolve, reject),
            };
        },
    }),
    update: (table: Table, key: Row) => ({
        set: async (patch: Patch) => {
            const row = rowsOf(table).find(matches(key));
            if (!row) throw new Error(`no such row in ${table[TABLE]}`);
            apply(row, patch);
        },
    }),
    delete: async (table: Table, key: Row) => {
        const rows = rowsOf(table);
        const at = rows.findIndex(matches(key));
        if (at >= 0) rows.splice(at, 1);
        return at >= 0;
    },
};
