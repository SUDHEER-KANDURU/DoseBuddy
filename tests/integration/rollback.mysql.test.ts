import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createConnection } from "mysql2/promise";
import { disposableMysqlConfig, disposableMysqlUrl } from "./safe-db.ts";

const url = disposableMysqlUrl();
const config = disposableMysqlConfig();
const migrationPath = new URL("../../database-migrations.sql", import.meta.url);
const rollbackPath = new URL("../../.agents/tasks/db-migration-aiven/10-rollback-tier1-corrected.sql", import.meta.url);

async function fingerprint(db: any) {
  const [tables]: any = await db.query("SELECT table_name,table_rows,auto_increment FROM information_schema.tables WHERE table_schema=DATABASE() ORDER BY table_name");
  const [indexes]: any = await db.query("SELECT table_name,index_name,non_unique,seq_in_index,column_name FROM information_schema.statistics WHERE table_schema=DATABASE() ORDER BY table_name,index_name,seq_in_index");
  const [fks]: any = await db.query("SELECT table_name,constraint_name,column_name,referenced_table_name,referenced_column_name FROM information_schema.key_column_usage WHERE table_schema=DATABASE() AND referenced_table_name IS NOT NULL ORDER BY table_name,constraint_name,ordinal_position");
  const [counts]: any = await db.query("SELECT 'users' t,COUNT(*) n,SUM(CRC32(JSON_ARRAY(id,email,name))) h FROM users UNION ALL SELECT 'medications',COUNT(*),SUM(CRC32(JSON_ARRAY(id,user_id,name,dosage))) FROM medications UNION ALL SELECT 'medication_times',COUNT(*),SUM(CRC32(JSON_ARRAY(id,medication_id,time_of_day))) FROM medication_times UNION ALL SELECT 'intake_logs',COUNT(*),SUM(CRC32(JSON_ARRAY(id,marker_user_id,medication_id,date,time))) FROM intake_logs UNION ALL SELECT 'activities',COUNT(*),SUM(CRC32(JSON_ARRAY(id,user_id,type,message))) FROM activities UNION ALL SELECT 'vital_records',COUNT(*),SUM(CRC32(JSON_ARRAY(id,user_id,recorded_at))) FROM vital_records UNION ALL SELECT 'bmi_records',COUNT(*),SUM(CRC32(JSON_ARRAY(id,user_id,created_at))) FROM bmi_records UNION ALL SELECT 'ai_conversations',COUNT(*),SUM(CRC32(JSON_ARRAY(id,user_id,title))) FROM ai_conversations UNION ALL SELECT 'ai_messages',COUNT(*),SUM(CRC32(JSON_ARRAY(id,conversation_id,user_id,role,content))) FROM ai_messages UNION ALL SELECT 'symptom_entries',COUNT(*),SUM(CRC32(JSON_ARRAY(id,user_id,symptom,severity,onset_at))) FROM symptom_entries");
  return JSON.stringify({ tables, indexes, fks, counts });
}

async function fixture(db: any, explicitIndexes: boolean) {
  await db.query("SET FOREIGN_KEY_CHECKS=0; DROP TABLE IF EXISTS ai_messages,ai_conversations,symptom_entries,vital_records,bmi_records,activities,push_delivery_attempts,dose_occurrences,push_subscriptions,intake_logs,medication_times,medications,users; SET FOREIGN_KEY_CHECKS=1");
  const key = explicitIndexes ? ", KEY FKsae8ns7nscnqntu61xu8xxwl3(user_id)" : "";
  const mtKey = explicitIndexes ? ", KEY FK8sec1hxe2jf4ie0qcs6vpgrjt(medication_id)" : "";
  const iuKey = explicitIndexes ? ", KEY FKgyt5k1iyy35ivvm9850382hbb(marker_user_id), KEY FKqpa3kmkalq9trlq8jxrmj9rwq(medication_id)" : "";
  await db.query(`CREATE TABLE users(id BIGINT PRIMARY KEY,name VARCHAR(50),email VARCHAR(255) UNIQUE,password_hash VARCHAR(255),role VARCHAR(20),accepted_terms TINYINT DEFAULT 1);
    CREATE TABLE medications(id BIGINT AUTO_INCREMENT PRIMARY KEY,user_id BIGINT NOT NULL,name VARCHAR(255),dosage VARCHAR(50),instructions TEXT,start_date DATE,end_date DATE${key}, CONSTRAINT FKsae8ns7nscnqntu61xu8xxwl3 FOREIGN KEY(user_id) REFERENCES users(id));
    CREATE TABLE medication_times(id BIGINT AUTO_INCREMENT PRIMARY KEY,medication_id BIGINT NOT NULL,time_of_day TIME${mtKey}, CONSTRAINT FK8sec1hxe2jf4ie0qcs6vpgrjt FOREIGN KEY(medication_id) REFERENCES medications(id));
    CREATE TABLE intake_logs(id BIGINT AUTO_INCREMENT PRIMARY KEY,marker_user_id BIGINT,medication_id BIGINT,date DATE,time TIME,status VARCHAR(16),scheduled_time DATETIME,taken_time DATETIME,missed_time DATETIME,email_reminder_sent TINYINT,created_at DATETIME,updated_at DATETIME${iuKey}, CONSTRAINT FKgyt5k1iyy35ivvm9850382hbb FOREIGN KEY(marker_user_id) REFERENCES users(id), CONSTRAINT FKqpa3kmkalq9trlq8jxrmj9rwq FOREIGN KEY(medication_id) REFERENCES medications(id));
    CREATE TABLE activities(id BIGINT AUTO_INCREMENT PRIMARY KEY,user_id BIGINT NOT NULL,type VARCHAR(64) NOT NULL,message TEXT NOT NULL,related_entity_type VARCHAR(64) NOT NULL,related_entity_id BIGINT NOT NULL,created_at DATETIME NOT NULL,KEY idx_activities_user_time(user_id,created_at));
    CREATE TABLE vital_records(id BIGINT AUTO_INCREMENT PRIMARY KEY,user_id BIGINT NOT NULL,recorded_at DATETIME NOT NULL,KEY idx_vital_records_user_time(user_id,recorded_at));
    CREATE TABLE bmi_records(id BIGINT AUTO_INCREMENT PRIMARY KEY,user_id BIGINT NOT NULL,created_at DATETIME NOT NULL,KEY idx_bmi_records_user_time(user_id,created_at));
    CREATE TABLE ai_conversations(id VARCHAR(64) PRIMARY KEY,user_id BIGINT NOT NULL,title VARCHAR(255) NOT NULL DEFAULT 'New Conversation',summary TEXT NULL,active_topic VARCHAR(255) NULL,created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,INDEX idx_ai_conversations_user(user_id,updated_at),CONSTRAINT fk_ai_conversations_user FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE);
    CREATE TABLE ai_messages(id BIGINT AUTO_INCREMENT PRIMARY KEY,conversation_id VARCHAR(64) NOT NULL,user_id BIGINT NOT NULL,role VARCHAR(32) NOT NULL,content MEDIUMTEXT NOT NULL,intent VARCHAR(64) NULL,active_topic VARCHAR(255) NULL,created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,INDEX idx_ai_messages_conv(conversation_id,created_at),INDEX idx_ai_messages_user(user_id,created_at),CONSTRAINT fk_ai_messages_conv FOREIGN KEY(conversation_id) REFERENCES ai_conversations(id) ON DELETE CASCADE,CONSTRAINT fk_ai_messages_user FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE);
    CREATE TABLE symptom_entries(id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,user_id BIGINT NOT NULL,medication_id BIGINT NULL,symptom VARCHAR(120) NOT NULL,severity TINYINT NOT NULL,onset_at DATETIME(3) NOT NULL,duration_minutes INT NULL,time_zone VARCHAR(64) NOT NULL DEFAULT 'UTC',notes VARCHAR(2000) NULL,possible_side_effect BOOLEAN NOT NULL DEFAULT FALSE,status VARCHAR(16) NOT NULL DEFAULT 'ONGOING',resolved_at DATETIME(3) NULL,created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),INDEX idx_symptom_user_onset(user_id,onset_at),CONSTRAINT fk_symptom_user FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE,CONSTRAINT fk_symptom_medication FOREIGN KEY(medication_id) REFERENCES medications(id) ON DELETE SET NULL,CONSTRAINT chk_symptom_severity CHECK(severity BETWEEN 1 AND 10),CONSTRAINT chk_symptom_duration CHECK(duration_minutes IS NULL OR duration_minutes BETWEEN 1 AND 525600),CONSTRAINT chk_symptom_status CHECK(status IN ('ONGOING','RESOLVED')));
    INSERT INTO users VALUES(1,'fixture','fixture@example.test','hash','PATIENT',1);
    INSERT INTO medications(user_id,name,dosage,start_date,end_date) VALUES(1,'Fixture','1mg','2026-01-01','2026-12-31');
    INSERT INTO medication_times(medication_id,time_of_day) VALUES(1,'08:00:00');
    INSERT INTO intake_logs(marker_user_id,medication_id,date,time,status) VALUES(1,1,'2026-01-01','08:00:00','TAKEN');
    INSERT INTO activities(user_id,type,message,related_entity_type,related_entity_id,created_at) VALUES(1,'fixture','fixture activity','medication',1,'2026-01-01 08:00:00');
    INSERT INTO vital_records(user_id,recorded_at) VALUES(1,'2026-01-01 08:00:00');
    INSERT INTO bmi_records(user_id,created_at) VALUES(1,'2026-01-01 08:00:00');
    INSERT INTO ai_conversations(id,user_id,title) VALUES('fixture-conversation',1,'fixture');
    INSERT INTO ai_messages(conversation_id,user_id,role,content) VALUES('fixture-conversation',1,'user','fixture message');
    INSERT INTO symptom_entries(user_id,symptom,severity,onset_at,time_zone) VALUES(1,'fixture symptom',3,'2026-01-01 08:00:00','UTC')`);
}

for (const explicitIndexes of [false, true]) test(`rollback cycle preserves legacy schema (${explicitIndexes ? "explicit" : "implicit"} FK indexes)`, { skip: !url }, async () => {
  const db = await createConnection({ ...config!, multipleStatements: true });
  const migration = await readFile(migrationPath, "utf8");
  const rollback = await readFile(rollbackPath, "utf8");
  try {
    const [prior]: any = await db.query("SHOW TABLES"); assert.equal(prior.length, 0, "disposable test schema must start empty");
    await fixture(db, explicitIndexes); const before = await fingerprint(db);
    await db.query(migration); await db.query(rollback); assert.equal(await fingerprint(db), before, "migrate then rollback must restore legacy state");
    await db.query(rollback); assert.equal(await fingerprint(db), before, "repeated rollback must converge");
    await db.query(migration); await db.query(rollback); assert.equal(await fingerprint(db), before, "migrate rollback migrate rollback must restore legacy state");
    const [unsupported]: any = await db.query("SELECT f.table_name,f.constraint_name FROM information_schema.key_column_usage f WHERE f.table_schema=DATABASE() AND f.referenced_table_name IS NOT NULL AND NOT EXISTS(SELECT 1 FROM information_schema.statistics s WHERE s.table_schema=f.table_schema AND s.table_name=f.table_name AND s.column_name=f.column_name AND s.seq_in_index=1)");
    assert.deepEqual(unsupported, [], "every legacy foreign key must retain a supporting index");
  } finally { await db.query("SET FOREIGN_KEY_CHECKS=0; DROP TABLE IF EXISTS ai_messages,ai_conversations,symptom_entries,vital_records,bmi_records,activities,push_delivery_attempts,dose_occurrences,push_subscriptions,intake_logs,medication_times,medications,users; SET FOREIGN_KEY_CHECKS=1"); await db.end(); }
});

function rollbackStatements(sql: string) {
  return sql.split(/;\s*(?:\r?\n|$)/).map(part => part.trim()).filter(Boolean);
}

for (const explicitIndexes of [false, true]) test(`every rollback statement recovers after interruption (${explicitIndexes ? "explicit" : "implicit"} FK indexes)`, { skip: !url }, async () => {
  const migration = await readFile(migrationPath, "utf8");
  const rollback = await readFile(rollbackPath, "utf8");
  const statements = rollbackStatements(rollback);
  assert.ok(statements.length >= 20, `rollback statement sequence unexpectedly shortened: ${statements.length}`);
  let executed = 0;
  for (let interruption = 0; interruption < statements.length; interruption++) {
    const db = await createConnection({ ...config!, multipleStatements: true });
    try {
      const [prior]: any = await db.query("SHOW TABLES");
      assert.equal(prior.length, 0, `case ${interruption}: disposable schema must start empty`);
      await fixture(db, explicitIndexes);
      const legacy = await fingerprint(db);
      await db.query(migration);
      for (let index = 0; index <= interruption; index++) await db.query(statements[index]);
      const partial = await fingerprint(db);
      assert.ok(partial.length > 0, `case ${interruption}: partial state inspection must run`);
      await db.query(rollback);
      assert.equal(await fingerprint(db), legacy, `case ${interruption}: retry must restore legacy state after ${statements[interruption].slice(0, 60)}`);
      const [unsupported]: any = await db.query("SELECT f.constraint_name FROM information_schema.key_column_usage f WHERE f.table_schema=DATABASE() AND f.referenced_table_name IS NOT NULL AND NOT EXISTS(SELECT 1 FROM information_schema.statistics s WHERE s.table_schema=f.table_schema AND s.table_name=f.table_name AND s.column_name=f.column_name AND s.seq_in_index=1)");
      assert.deepEqual(unsupported, [], `case ${interruption}: recovery left an unsupported foreign key`);
      executed++;
    } finally {
      await db.query("SET FOREIGN_KEY_CHECKS=0; DROP TABLE IF EXISTS ai_messages,ai_conversations,symptom_entries,vital_records,bmi_records,activities,push_delivery_attempts,dose_occurrences,push_subscriptions,intake_logs,medication_times,medications,users; SET FOREIGN_KEY_CHECKS=1");
      await db.end();
    }
  }
  assert.equal(executed, statements.length, "every statement interruption must execute");
});
