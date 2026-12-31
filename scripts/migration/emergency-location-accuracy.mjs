import { readFile } from 'node:fs/promises';

/** Apply the additive accuracy column once. The caller must verify its database target. */
export async function applyEmergencyLocationAccuracy(db) {
  const inspect = async () => {
    const [rows] = await db.query(`SELECT DATA_TYPE AS dataType,NUMERIC_PRECISION AS numericPrecision,
      NUMERIC_SCALE AS numericScale,IS_NULLABLE AS isNullable
      FROM information_schema.columns WHERE table_schema=DATABASE()
      AND table_name='emergency_events' AND column_name='accuracy_m'`);
    return rows[0] ?? null;
  };
  const [[table]] = await db.query(`SELECT COUNT(*) AS n FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name='emergency_events' AND table_type='BASE TABLE'`);
  if (Number(table.n) !== 1) throw new Error('Emergency events table is missing or ambiguous');
  let column = await inspect();
  const needed = !column;
  if (!column) {
    const sql = (await readFile(new URL('./emergency-location-accuracy.sql', import.meta.url), 'utf8'))
      .replace(/^--.*$/gm, '').trim();
    if (!/^ALTER TABLE emergency_events ADD COLUMN accuracy_m DECIMAL\(8,2\) NULL;$/i.test(sql))
      throw new Error('Unexpected emergency accuracy migration SQL');
    try { await db.query(sql); }
    catch (error) { if (error?.code !== 'ER_DUP_FIELDNAME' && error?.errno !== 1060) throw error; }
    column = await inspect();
  }
  if (String(column?.dataType).toLowerCase() !== 'decimal' || Number(column.numericPrecision) !== 8 ||
      Number(column.numericScale) !== 2 || column.isNullable !== 'YES') {
    throw new Error('Unexpected emergency accuracy column definition');
  }
  return { applied: needed };
}
