import pg from "pg";

/** One column, in the form the catalog comparison stores. */
export interface ColumnCatalog {
  readonly name: string;
  readonly type: string;
  readonly nullable: boolean;
  /** `BY DEFAULT` for an identity column. Null when the column is not an identity. */
  readonly identity: "BY DEFAULT" | null;
  /** The Postgres column default expression, or null. */
  readonly default: string | null;
}

/** One index. `columns` is the key order. */
export interface IndexCatalog {
  readonly name: string;
  readonly unique: boolean;
  readonly primary: boolean;
  /** True for NULLS NOT DISTINCT: two rows whose keys differ only by nulls collide. */
  readonly nullsNotDistinct: boolean;
  readonly columns: readonly string[];
}

/** One foreign key and the ON DELETE action Postgres stored. */
export interface ForeignKeyCatalog {
  readonly name: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly referencedTable: string;
  readonly referencedColumns: readonly string[];
  readonly onDelete: "CASCADE" | "RESTRICT" | "NO ACTION" | "SET NULL" | "SET DEFAULT";
}

/** The product schema, excluding Kysely's own migration tables. */
export interface SchemaCatalog {
  readonly tables: Readonly<Record<string, { columns: readonly ColumnCatalog[]; indexes: readonly IndexCatalog[] }>>;
  readonly foreignKeys: readonly ForeignKeyCatalog[];
}

/** node-pg returns a Postgres text array as `{a,b}` unless a parser is registered. */
function textArray(value: string): string[] {
  if (value.length < 2 || !value.startsWith("{") || !value.endsWith("}")) {
    return [];
  }
  const inner = value.slice(1, -1);
  return inner.length === 0 ? [] : inner.split(",");
}

const DELETE_ACTION: Readonly<Record<string, ForeignKeyCatalog["onDelete"]>> = {
  a: "NO ACTION",
  r: "RESTRICT",
  c: "CASCADE",
  n: "SET NULL",
  d: "SET DEFAULT",
};

function columnType(row: {
  data_type: string;
  udt_name: string;
  character_maximum_length: number | null;
  numeric_precision: number | null;
  numeric_scale: number | null;
}): string {
  if (row.data_type === "ARRAY" && row.udt_name === "_text") {
    return "text[]";
  }
  if (row.data_type === "character varying") {
    return `character varying(${String(row.character_maximum_length)})`;
  }
  if (row.data_type === "numeric") {
    return `numeric(${String(row.numeric_precision)},${String(row.numeric_scale)})`;
  }
  if (row.data_type === "timestamp with time zone") {
    return "timestamptz";
  }
  return row.data_type;
}

/** How many Kysely migrations are recorded. A second migrate must leave it unchanged. */
export async function appliedMigrationCount(connectionString: string): Promise<string | undefined> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const applied = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM kysely_migration`);
    return applied.rows[0]?.count;
  } finally {
    await client.end();
  }
}

/** Reads tables, columns, indexes and foreign keys from a migrated database. */
export async function readCatalog(connectionString: string): Promise<SchemaCatalog> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const columns = await client.query<{
      table_name: string;
      column_name: string;
      data_type: string;
      udt_name: string;
      character_maximum_length: number | null;
      numeric_precision: number | null;
      numeric_scale: number | null;
      is_nullable: string;
      column_default: string | null;
      identity_generation: string | null;
    }>(
      `SELECT table_name, column_name, data_type, udt_name, character_maximum_length,
              numeric_precision, numeric_scale, is_nullable, column_default, identity_generation
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name NOT IN ('kysely_migration', 'kysely_migration_lock')
       ORDER BY table_name, ordinal_position`,
    );
    const indexes = await client.query<{
      table_name: string;
      index_name: string;
      is_unique: boolean;
      is_primary: boolean;
      nulls_not_distinct: boolean;
      columns: string;
    }>(
      `SELECT c.relname AS table_name,
              i.relname AS index_name,
              ix.indisunique AS is_unique,
              ix.indisprimary AS is_primary,
              ix.indnullsnotdistinct AS nulls_not_distinct,
              array_agg(a.attname ORDER BY k.ordinality) AS columns
       FROM pg_index ix
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_class c ON c.oid = ix.indrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ordinality) ON true
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
       WHERE n.nspname = 'public'
         AND c.relname NOT IN ('kysely_migration', 'kysely_migration_lock')
       GROUP BY c.relname, i.relname, ix.indisunique, ix.indisprimary, ix.indnullsnotdistinct
       ORDER BY c.relname, i.relname`,
    );
    const foreignKeys = await client.query<{
      name: string;
      table_name: string;
      columns: string;
      referenced_table: string;
      referenced_columns: string;
      confdeltype: string;
    }>(
      `SELECT con.conname AS name,
              src.relname AS table_name,
              array_agg(sa.attname ORDER BY sk.ordinality) AS columns,
              tgt.relname AS referenced_table,
              array_agg(ta.attname ORDER BY tk.ordinality) AS referenced_columns,
              con.confdeltype
       FROM pg_constraint con
       JOIN pg_class src ON src.oid = con.conrelid
       JOIN pg_class tgt ON tgt.oid = con.confrelid
       JOIN pg_namespace n ON n.oid = src.relnamespace
       JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS sk(attnum, ordinality) ON true
       JOIN pg_attribute sa ON sa.attrelid = src.oid AND sa.attnum = sk.attnum
       JOIN LATERAL unnest(con.confkey) WITH ORDINALITY AS tk(attnum, ordinality)
         ON tk.ordinality = sk.ordinality
       JOIN pg_attribute ta ON ta.attrelid = tgt.oid AND ta.attnum = tk.attnum
       WHERE con.contype = 'f' AND n.nspname = 'public'
       GROUP BY con.conname, src.relname, tgt.relname, con.confdeltype
       ORDER BY con.conname`,
    );

    const tables: Record<string, { columns: ColumnCatalog[]; indexes: IndexCatalog[] }> = {};
    for (const row of columns.rows) {
      const table = tables[row.table_name] ?? { columns: [], indexes: [] };
      table.columns.push({
        name: row.column_name,
        type: columnType(row),
        nullable: row.is_nullable === "YES",
        identity: row.identity_generation === "BY DEFAULT" ? "BY DEFAULT" : null,
        default: row.column_default,
      });
      tables[row.table_name] = table;
    }
    for (const row of indexes.rows) {
      const table = tables[row.table_name];
      if (table === undefined) {
        continue;
      }
      table.indexes.push({
        name: row.index_name,
        unique: row.is_unique,
        primary: row.is_primary,
        nullsNotDistinct: row.nulls_not_distinct,
        columns: textArray(row.columns),
      });
    }
    return {
      tables,
      foreignKeys: foreignKeys.rows.map((row) => ({
        name: row.name,
        table: row.table_name,
        columns: textArray(row.columns),
        referencedTable: row.referenced_table,
        referencedColumns: textArray(row.referenced_columns),
        onDelete: DELETE_ACTION[row.confdeltype] ?? "NO ACTION",
      })),
    };
  } finally {
    await client.end();
  }
}
