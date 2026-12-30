import type { DbExecutor } from '@agimon-ai/po-contract/db';

interface SchemaObject {
  readonly type: string;
  readonly name: string;
  readonly sql: string | null;
}

// Include dependent definitions on the target relation as well as cataloguing indexes by name.
// Otherwise a correctly prefixed index or trigger could modify a different package's table.
const POSTGRES_OBJECTS = `
  SELECT c.relkind::text AS type, CASE WHEN n.nspname = current_schema() THEN c.relname::text
      ELSE ':' || quote_ident(n.nspname) || '.' || quote_ident(c.relname) END AS name,
    jsonb_build_array(
      c.oid, c.relowner, c.relacl, c.reloptions, c.relrowsecurity, c.relforcerowsecurity,
      CASE WHEN c.relkind IN ('v', 'm') THEN pg_get_viewdef(c.oid) END,
      CASE WHEN c.relkind IN ('i', 'I') THEN pg_get_indexdef(c.oid) END,
      (SELECT jsonb_agg(jsonb_build_array(a.attname, a.atttypid, a.atttypmod, a.attnotnull,
                a.attidentity, a.attgenerated, a.attcollation, pg_get_expr(d.adbin, d.adrelid)) ORDER BY a.attnum)
         FROM pg_catalog.pg_attribute a
         LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped),
      (SELECT jsonb_agg(jsonb_build_array(k.conname, pg_get_constraintdef(k.oid)) ORDER BY k.oid)
         FROM pg_catalog.pg_constraint k WHERE k.conrelid = c.oid),
      (SELECT jsonb_agg(pg_get_indexdef(i.indexrelid) ORDER BY i.indexrelid)
         FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid),
      (SELECT jsonb_agg(jsonb_build_array(t.tgenabled, pg_get_triggerdef(t.oid)) ORDER BY t.oid)
         FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal)
    )::text AS sql
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
  UNION ALL
  SELECT 'schema', ':' || nspname, jsonb_build_array(oid, nspowner, nspacl)::text
    FROM pg_catalog.pg_namespace WHERE nspname NOT LIKE 'pg_%'
  UNION ALL
  SELECT 'trigger', t.tgname::text || ':' || t.tgrelid::text, pg_get_triggerdef(t.oid)
    FROM pg_catalog.pg_trigger t WHERE NOT t.tgisinternal`;

/** Include definitions, not data or mutable planner statistics, in the migration guard. */
export async function schemaObjects(executor: DbExecutor): Promise<Map<string, string>> {
  const rows = await executor.all<SchemaObject>(POSTGRES_OBJECTS);
  return new Map(rows.map((row) => [`${row.type}\0${row.name}\0${row.name}`, row.sql ?? '']));
}
