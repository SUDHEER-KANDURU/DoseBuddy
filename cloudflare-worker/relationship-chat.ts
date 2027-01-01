type Db = { query(sql: string, values?: unknown[]): Promise<[any, unknown]> };

export const validChatId = (value: unknown) => Number.isSafeInteger(Number(value)) && Number(value) > 0;
export const validChatRequestId = (value: unknown) => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

export async function chatThreads(db: Db, actorId: number) {
  const [rows] = await db.query(`SELECT r.id AS relationshipId,r.patient_id AS patientId,r.caregiver_user_id AS caregiverId,
    p.name AS patientName,c.name AS caregiverName,
    (SELECT COUNT(*) FROM caregiver_chat_messages m WHERE m.relationship_id=r.id AND m.sender_user_id<>? AND m.read_at IS NULL) AS unreadCount,
    (SELECT MAX(m.id) FROM caregiver_chat_messages m WHERE m.relationship_id=r.id) AS lastMessageId
    FROM caregiver_relationships r JOIN users p ON p.id=r.patient_id JOIN users c ON c.id=r.caregiver_user_id
    WHERE (r.patient_id=? OR r.caregiver_user_id=?) AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL
    ORDER BY COALESCE(lastMessageId,0) DESC,r.id DESC LIMIT 100`, [actorId, actorId, actorId]);
  return rows.map((row: any) => ({ ...row, unreadCount: Number(row.unreadCount || 0) }));
}

export async function chatMessages(db: Db, relationshipId: number, actorId: number, afterId = 0, beforeId = 0) {
  const [rows] = await db.query(`SELECT m.id,m.sender_user_id AS senderId,m.client_message_id AS clientMessageId,m.body,
    DATE_FORMAT(m.created_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt,
    DATE_FORMAT(m.read_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS readAt
    FROM caregiver_chat_messages m JOIN caregiver_relationships r ON r.id=m.relationship_id
    WHERE r.id=? AND (r.patient_id=? OR r.caregiver_user_id=?) AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL
      AND m.id>? ${beforeId ? "AND m.id<?" : ""} ORDER BY m.id ${afterId ? "ASC" : "DESC"} LIMIT 100`,
    [relationshipId, actorId, actorId, afterId, ...(beforeId ? [beforeId] : [])]);
  return afterId ? rows : rows.reverse();
}

export async function sendChatMessage(db: Db, relationshipId: number, actorId: number, requestId: string, body: string) {
  const [result] = await db.query(`INSERT IGNORE INTO caregiver_chat_messages (relationship_id,sender_user_id,client_message_id,body,created_at)
    SELECT r.id,?, ?, ?,UTC_TIMESTAMP(3) FROM caregiver_relationships r
    WHERE r.id=? AND (r.patient_id=? OR r.caregiver_user_id=?) AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL`,
    [actorId, requestId, body, relationshipId, actorId, actorId]);
  if (Number(result.affectedRows) !== 1) {
    const [existing] = await db.query(`SELECT m.id FROM caregiver_chat_messages m JOIN caregiver_relationships r ON r.id=m.relationship_id
      WHERE r.id=? AND (r.patient_id=? OR r.caregiver_user_id=?) AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL
      AND m.sender_user_id=? AND m.client_message_id=? LIMIT 1`, [relationshipId, actorId, actorId, actorId, requestId]);
    if (!existing.length) return null;
  }
  const [rows] = await db.query(`SELECT m.id,m.sender_user_id AS senderId,m.client_message_id AS clientMessageId,m.body,
    DATE_FORMAT(m.created_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS createdAt,
    DATE_FORMAT(m.read_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS readAt
    FROM caregiver_chat_messages m JOIN caregiver_relationships r ON r.id=m.relationship_id
    WHERE r.id=? AND (r.patient_id=? OR r.caregiver_user_id=?) AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL
      AND m.sender_user_id=? AND m.client_message_id=? LIMIT 1`, [relationshipId, actorId, actorId, actorId, requestId]);
  return rows[0] || null;
}

export async function markChatRead(db: Db, relationshipId: number, actorId: number) {
  const [result] = await db.query(`UPDATE caregiver_chat_messages m JOIN caregiver_relationships r ON r.id=m.relationship_id
    SET m.read_at=UTC_TIMESTAMP(3) WHERE r.id=? AND (r.patient_id=? OR r.caregiver_user_id=?)
    AND r.status='ACTIVE' AND r.patient_consent_at IS NOT NULL AND m.sender_user_id<>? AND m.read_at IS NULL`,
    [relationshipId, actorId, actorId, actorId]);
  return Number(result.affectedRows || 0);
}
