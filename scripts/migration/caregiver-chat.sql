-- Additive, repeatable. Message access is always checked against the active relationship.
CREATE TABLE IF NOT EXISTS caregiver_chat_messages (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  relationship_id BIGINT UNSIGNED NOT NULL,
  sender_user_id BIGINT NOT NULL,
  client_message_id CHAR(36) NOT NULL,
  body VARCHAR(2000) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  read_at DATETIME(3) NULL,
  UNIQUE KEY uq_caregiver_chat_request (relationship_id,sender_user_id,client_message_id),
  KEY idx_caregiver_chat_thread (relationship_id,id),
  KEY idx_caregiver_chat_unread (relationship_id,read_at,sender_user_id),
  CONSTRAINT fk_caregiver_chat_relationship FOREIGN KEY (relationship_id) REFERENCES caregiver_relationships(id) ON DELETE CASCADE,
  CONSTRAINT fk_caregiver_chat_sender FOREIGN KEY (sender_user_id) REFERENCES users(id) ON DELETE CASCADE
);
