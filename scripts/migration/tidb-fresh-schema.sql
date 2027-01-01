-- DoseBuddy fresh TiDB schema. DDL only; no historical user or patient data.
-- Baseline: 24 table definitions from the verified 2026-12-21 MySQL backup.
-- Added: AI conversation persistence (2), emergency sharing (3), and water tracker (3).
-- Execute only after confirming the connected database is the empty TiDB dosebuddy schema.
-- The Cloudflare Worker connects through @tidbcloud/serverless and DATABASE_URL.

CREATE TABLE IF NOT EXISTS `auth_otp_challenges` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `email` varchar(254) NOT NULL,
  `purpose` varchar(16) NOT NULL,
  `otp_hash` char(64) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `expires_at` datetime(3) NOT NULL,
  `last_sent_at` datetime(3) NOT NULL,
  `attempt_count` tinyint unsigned NOT NULL DEFAULT '0',
  `verified_at` datetime(3) DEFAULT NULL,
  `ticket_hash` char(64) DEFAULT NULL,
  `ticket_expires_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_auth_otp_email_purpose` (`email`,`purpose`),
  CONSTRAINT `chk_auth_otp_purpose` CHECK ((`purpose` in (_utf8mb4'REGISTER',_utf8mb4'RESET',_utf8mb4'VERIFY')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `auth_otp_rate_limits` (
  `scope` varchar(16) NOT NULL,
  `identifier_hash` char(64) NOT NULL,
  `window_start` datetime NOT NULL,
  `request_count` int NOT NULL DEFAULT '0',
  PRIMARY KEY (`scope`,`identifier_hash`,`window_start`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `bmi_records` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `bmi_category` varchar(255) NOT NULL,
  `bmi_value` double NOT NULL,
  `created_at` datetime(6) NOT NULL,
  `height` double NOT NULL,
  `user_id` bigint NOT NULL,
  `weight` double NOT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `symptom_entries` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `created_at` datetime(6) NOT NULL,
  `duration_minutes` int DEFAULT NULL,
  `medication_id` bigint DEFAULT NULL,
  `notes` varchar(2000) DEFAULT NULL,
  `onset_at` datetime(6) NOT NULL,
  `possible_side_effect` bit(1) NOT NULL,
  `resolved_at` datetime(6) DEFAULT NULL,
  `severity` int NOT NULL,
  `status` varchar(16) NOT NULL,
  `symptom` varchar(120) NOT NULL,
  `time_zone` varchar(64) NOT NULL,
  `updated_at` datetime(6) NOT NULL,
  `user_id` bigint NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_symptom_user_onset` (`user_id`,`onset_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `user_streaks` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `current_streak` int NOT NULL,
  `last_perfect_date` date DEFAULT NULL,
  `longest_streak` int NOT NULL,
  `streak_start_date` date DEFAULT NULL,
  `unlocked_badges` varchar(1000) DEFAULT NULL,
  `updated_at` datetime(6) DEFAULT NULL,
  `user_id` bigint NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `UK_ohm7b8slvdgmrmgisi5sg2uye` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `users` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `accepted_terms` tinyint(1) DEFAULT '0',
  `accepted_terms_timestamp` datetime(6) DEFAULT NULL,
  `created_at` datetime(6) DEFAULT NULL,
  `dob` date DEFAULT NULL,
  `email` varchar(255) NOT NULL,
  `email_verified` tinyint(1) DEFAULT '0',
  `emergency_contact` varchar(255) DEFAULT NULL,
  `gender` varchar(255) DEFAULT NULL,
  `name` varchar(255) DEFAULT NULL,
  `otp` varchar(255) DEFAULT NULL,
  `otp_expiry` datetime(6) DEFAULT NULL,
  `password_hash` varchar(255) NOT NULL,
  `patient_email` varchar(255) DEFAULT NULL,
  `phone` varchar(255) DEFAULT NULL,
  `role` varchar(255) DEFAULT NULL,
  `updated_at` datetime(6) DEFAULT NULL,
  `time_zone` varchar(64) DEFAULT NULL,
  `language_code` varchar(16) NOT NULL DEFAULT 'en',
  `email_verified_at` datetime(3) DEFAULT NULL,
  `auth_version` int NOT NULL DEFAULT '0',
  PRIMARY KEY (`id`),
  UNIQUE KEY `UK_6dotkott2kjsp8vw4d0m25fb7` (`email`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `activities` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `created_at` datetime(6) NOT NULL,
  `message` varchar(500) NOT NULL,
  `metadata` text,
  `related_entity_id` bigint DEFAULT NULL,
  `related_entity_type` varchar(50) DEFAULT NULL,
  `type` varchar(50) NOT NULL,
  `user_id` bigint NOT NULL,
  PRIMARY KEY (`id`),
  KEY `FKq6cjukylkgxdjkm9npk9va2f2` (`user_id`),
  CONSTRAINT `FKq6cjukylkgxdjkm9npk9va2f2` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `auth_external_identities` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `user_id` bigint NOT NULL,
  `provider` varchar(32) NOT NULL,
  `provider_subject` varchar(255) NOT NULL,
  `provider_email` varchar(254) NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_auth_identity_subject` (`provider`,`provider_subject`),
  UNIQUE KEY `uq_auth_identity_user_provider` (`user_id`,`provider`),
  CONSTRAINT `fk_auth_identity_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `caregiver_invitations` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `patient_id` bigint NOT NULL,
  `caregiver_email` varchar(254) NOT NULL,
  `status` enum('PENDING','ACCEPTED','EXPIRED','CANCELLED') NOT NULL DEFAULT 'PENDING',
  `can_view_medication_schedule` tinyint(1) NOT NULL DEFAULT '0',
  `can_view_adherence_history` tinyint(1) NOT NULL DEFAULT '0',
  `can_view_symptoms` tinyint(1) NOT NULL DEFAULT '0',
  `can_view_water_intake` tinyint(1) NOT NULL DEFAULT '0',
  `receive_missed_dose_alerts` tinyint(1) NOT NULL DEFAULT '0',
  `receive_chatbot_alerts` tinyint(1) NOT NULL DEFAULT '0',
  `patient_consent_at` datetime(3) NOT NULL,
  `chatbot_consent_at` datetime(3) DEFAULT NULL,
  `expires_at` datetime(3) NOT NULL,
  `accepted_at` datetime(3) DEFAULT NULL,
  `canceled_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `pending_slot` tinyint GENERATED ALWAYS AS ((case when (`status` = _utf8mb4'PENDING') then 1 else NULL end)) STORED,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_caregiver_pending_invite` (`patient_id`,`caregiver_email`,`pending_slot`),
  KEY `idx_caregiver_invite_email_status` (`caregiver_email`,`status`,`expires_at`),
  KEY `idx_caregiver_invite_patient` (`patient_id`,`status`,`created_at`),
  CONSTRAINT `fk_caregiver_invite_patient` FOREIGN KEY (`patient_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `caregiver_relationships` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `patient_id` bigint NOT NULL,
  `caregiver_user_id` bigint NOT NULL,
  `status` enum('ACTIVE','REVOKED') NOT NULL DEFAULT 'ACTIVE',
  `can_view_medication_schedule` tinyint(1) NOT NULL DEFAULT '0',
  `can_view_adherence_history` tinyint(1) NOT NULL DEFAULT '0',
  `can_view_symptoms` tinyint(1) NOT NULL DEFAULT '0',
  `can_view_water_intake` tinyint(1) NOT NULL DEFAULT '0',
  `receive_missed_dose_alerts` tinyint(1) NOT NULL DEFAULT '0',
  `receive_chatbot_alerts` tinyint(1) NOT NULL DEFAULT '0',
  `patient_consent_at` datetime(3) NOT NULL,
  `chatbot_consent_at` datetime(3) DEFAULT NULL,
  `revoked_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_caregiver_relationship` (`patient_id`,`caregiver_user_id`),
  KEY `idx_caregiver_relationship_active` (`caregiver_user_id`,`status`,`patient_id`),
  KEY `idx_patient_relationship_active` (`patient_id`,`status`,`caregiver_user_id`),
  CONSTRAINT `fk_caregiver_relationship_patient` FOREIGN KEY (`patient_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_caregiver_relationship_user` FOREIGN KEY (`caregiver_user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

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

CREATE TABLE IF NOT EXISTS `medications` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `dosage` varchar(255) DEFAULT NULL,
  `end_date` date DEFAULT NULL,
  `instructions` varchar(255) DEFAULT NULL,
  `name` varchar(255) DEFAULT NULL,
  `start_date` date DEFAULT NULL,
  `user_id` bigint DEFAULT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `schedule_version` bigint NOT NULL DEFAULT '1',
  PRIMARY KEY (`id`),
  KEY `idx_medications_user_active` (`user_id`,`active`),
  CONSTRAINT `FKsae8ns7nscnqntu61xu8xxwl3` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `dose_occurrences` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `medication_id` bigint NOT NULL,
  `user_id` bigint NOT NULL,
  `schedule_version` bigint NOT NULL,
  `local_date` date NOT NULL,
  `local_time` time NOT NULL,
  `scheduled_at_utc` datetime(3) NOT NULL,
  `state` varchar(16) NOT NULL DEFAULT 'PENDING',
  `taken_at` datetime(3) DEFAULT NULL,
  `missed_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  `snooze_until` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_dose_occurrence_schedule` (`medication_id`,`schedule_version`,`local_date`,`local_time`),
  KEY `idx_dose_occurrence_state_time` (`state`,`scheduled_at_utc`),
  KEY `idx_streak_occurrence_user_date` (`user_id`,`local_date`),
  CONSTRAINT `fk_occurrence_medication` FOREIGN KEY (`medication_id`) REFERENCES `medications` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_occurrence_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `intake_logs` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `created_at` datetime(6) DEFAULT NULL,
  `date` date DEFAULT NULL,
  `email_reminder_sent` tinyint(1) DEFAULT '0',
  `missed_time` datetime(6) DEFAULT NULL,
  `scheduled_time` datetime(6) DEFAULT NULL,
  `status` varchar(255) DEFAULT NULL,
  `taken_time` datetime(6) DEFAULT NULL,
  `time` time(6) DEFAULT NULL,
  `updated_at` datetime(6) DEFAULT NULL,
  `marker_user_id` bigint DEFAULT NULL,
  `medication_id` bigint DEFAULT NULL,
  `occurrence_id` bigint DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_intake_logs_occurrence` (`occurrence_id`),
  UNIQUE KEY `uq_intake_logs_slot` (`marker_user_id`,`medication_id`,`date`,`time`),
  KEY `idx_intake_logs_user_date` (`marker_user_id`,`date`),
  KEY `idx_intake_logs_med_date_time` (`medication_id`,`date`,`time`),
  CONSTRAINT `fk_intake_logs_occurrence` FOREIGN KEY (`occurrence_id`) REFERENCES `dose_occurrences` (`id`) ON DELETE SET NULL,
  CONSTRAINT `FKgyt5k1iyy35ivvm9850382hbb` FOREIGN KEY (`marker_user_id`) REFERENCES `users` (`id`),
  CONSTRAINT `FKqpa3kmkalq9trlq8jxrmj9rwq` FOREIGN KEY (`medication_id`) REFERENCES `medications` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `medication_times` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `time_of_day` time(6) DEFAULT NULL,
  `medication_id` bigint DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_medication_times_med` (`medication_id`),
  CONSTRAINT `FK8sec1hxe2jf4ie0qcs6vpgrjt` FOREIGN KEY (`medication_id`) REFERENCES `medications` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `medicine_refill_reminders` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `medication_id` bigint NOT NULL,
  `user_id` bigint NOT NULL,
  `cycle` int NOT NULL,
  `target_date` date NOT NULL,
  `due_date` date NOT NULL,
  `reason` varchar(8) NOT NULL,
  `dismissed_at` datetime(3) DEFAULT NULL,
  `superseded_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_medicine_refill_cycle` (`medication_id`,`cycle`),
  KEY `idx_medicine_refill_user_due` (`user_id`,`due_date`),
  CONSTRAINT `fk_medicine_refill_med` FOREIGN KEY (`medication_id`) REFERENCES `medications` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_medicine_refill_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `chk_medicine_refill_reason` CHECK ((`reason` in (_utf8mb4'COURSE',_utf8mb4'STOCK')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `medicine_stock_transactions` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `medication_id` bigint NOT NULL,
  `user_id` bigint NOT NULL,
  `kind` varchar(12) NOT NULL,
  `occurrence_id` bigint DEFAULT NULL,
  `idempotency_key` varchar(100) NOT NULL,
  `delta` decimal(12,3) NOT NULL,
  `resulting_quantity` decimal(12,3) NOT NULL,
  `local_date` date DEFAULT NULL,
  `reason` varchar(500) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_medicine_stock_event` (`medication_id`,`idempotency_key`),
  KEY `idx_medicine_stock_user` (`user_id`,`medication_id`,`created_at`),
  KEY `idx_medicine_stock_occurrence` (`occurrence_id`),
  CONSTRAINT `fk_medicine_stock_med` FOREIGN KEY (`medication_id`) REFERENCES `medications` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_medicine_stock_occurrence` FOREIGN KEY (`occurrence_id`) REFERENCES `dose_occurrences` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_medicine_stock_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `chk_medicine_stock_kind` CHECK ((`kind` in (_utf8mb4'INITIAL',_utf8mb4'DOSE',_utf8mb4'REFILL',_utf8mb4'ADJUST'))),
  CONSTRAINT `chk_medicine_stock_result` CHECK ((`resulting_quantity` >= 0))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `medicine_tracking` (
  `medication_id` bigint NOT NULL,
  `user_id` bigint NOT NULL,
  `stock_enabled` tinyint(1) NOT NULL DEFAULT '0',
  `quantity` decimal(12,3) DEFAULT NULL,
  `unit` varchar(16) DEFAULT NULL,
  `quantity_per_dose` decimal(12,3) DEFAULT NULL,
  `quantity_by_time` json DEFAULT NULL,
  `low_threshold` decimal(12,3) DEFAULT NULL,
  `course_start_date` date DEFAULT NULL,
  `course_end_date` date DEFAULT NULL,
  `duration_days` smallint DEFAULT NULL,
  `refill_instructions` varchar(500) DEFAULT NULL,
  `cycle` int NOT NULL DEFAULT '1',
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`medication_id`),
  KEY `idx_medicine_tracking_user` (`user_id`),
  CONSTRAINT `fk_medicine_tracking_med` FOREIGN KEY (`medication_id`) REFERENCES `medications` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_medicine_tracking_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `chk_medicine_tracking_dose` CHECK (((`quantity_per_dose` is null) or (`quantity_per_dose` > 0))),
  CONSTRAINT `chk_medicine_tracking_duration` CHECK (((`duration_days` is null) or (`duration_days` between 1 and 365))),
  CONSTRAINT `chk_medicine_tracking_qty` CHECK (((`quantity` is null) or (`quantity` >= 0))),
  CONSTRAINT `chk_medicine_tracking_unit` CHECK (((`unit` is null) or (`unit` in (_utf8mb4'TABLET',_utf8mb4'CAPSULE',_utf8mb4'ML',_utf8mb4'BOTTLE',_utf8mb4'SACHET',_utf8mb4'DROP'))))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `push_subscriptions` (
  `id` int NOT NULL AUTO_INCREMENT,
  `user_id` bigint NOT NULL,
  `endpoint` text NOT NULL,
  `subscription_data` text NOT NULL,
  `active` tinyint(1) DEFAULT '1',
  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_user_active` (`user_id`,`active`),
  KEY `idx_endpoint` (`endpoint`(255)),
  CONSTRAINT `push_subscriptions_ibfk_1` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `caregiver_alert_attempts` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `event_key` varchar(191) NOT NULL,
  `event_type` enum('MISSED_DOSE','PATIENT_APPROVED_CHAT') NOT NULL,
  `relationship_id` bigint unsigned NOT NULL,
  `subscription_id` int NOT NULL,
  `occurrence_id` bigint DEFAULT NULL,
  `outcome` enum('CLAIMED','SENT','RETRY','FAILED','EXPIRED','UNCERTAIN') NOT NULL,
  `attempt_count` tinyint unsigned NOT NULL DEFAULT '1',
  `provider_status` smallint DEFAULT NULL,
  `error_category` varchar(64) DEFAULT NULL,
  `next_attempt_at` datetime(3) DEFAULT NULL,
  `dispatch_started_at` datetime(3) DEFAULT NULL,
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_caregiver_alert_dedupe` (`event_key`,`relationship_id`,`subscription_id`),
  KEY `idx_caregiver_alert_retry` (`outcome`,`next_attempt_at`),
  KEY `fk_caregiver_alert_relationship` (`relationship_id`),
  KEY `fk_caregiver_alert_subscription` (`subscription_id`),
  KEY `fk_caregiver_alert_occurrence` (`occurrence_id`),
  CONSTRAINT `fk_caregiver_alert_occurrence` FOREIGN KEY (`occurrence_id`) REFERENCES `dose_occurrences` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_caregiver_alert_relationship` FOREIGN KEY (`relationship_id`) REFERENCES `caregiver_relationships` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_caregiver_alert_subscription` FOREIGN KEY (`subscription_id`) REFERENCES `push_subscriptions` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `missed_notifications` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `event_id` varchar(191) NOT NULL,
  `user_id` bigint NOT NULL,
  `occurrence_id` bigint DEFAULT NULL,
  `title` varchar(120) NOT NULL,
  `body` varchar(500) NOT NULL,
  `local_date` date NOT NULL,
  `local_time` time NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `read_at` datetime(3) DEFAULT NULL,
  `dismissed_at` datetime(3) DEFAULT NULL,
  `push_outcome` varchar(24) NOT NULL DEFAULT 'PENDING',
  `push_subscription_id` int DEFAULT NULL,
  `push_claim_token` varchar(64) DEFAULT NULL,
  `push_attempt_count` int NOT NULL DEFAULT '0',
  `push_next_attempt_at` datetime(3) DEFAULT NULL,
  `push_lease_expires_at` datetime(3) DEFAULT NULL,
  `push_dispatch_started_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_missed_event` (`event_id`),
  KEY `idx_missed_user_time` (`user_id`,`created_at`),
  KEY `idx_missed_retry` (`push_outcome`,`push_next_attempt_at`),
  KEY `fk_missed_notification_occurrence` (`occurrence_id`),
  KEY `fk_missed_notification_subscription` (`push_subscription_id`),
  CONSTRAINT `fk_missed_notification_occurrence` FOREIGN KEY (`occurrence_id`) REFERENCES `dose_occurrences` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_missed_notification_subscription` FOREIGN KEY (`push_subscription_id`) REFERENCES `push_subscriptions` (`id`) ON DELETE SET NULL,
  CONSTRAINT `fk_missed_notification_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `chk_missed_push_outcome` CHECK ((`push_outcome` in (_utf8mb4'PENDING',_utf8mb4'CLAIMED',_utf8mb4'RETRY',_utf8mb4'SENT',_utf8mb4'FAILED',_utf8mb4'UNCERTAIN',_utf8mb4'NO_SUBSCRIPTION',_utf8mb4'HISTORICAL')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `in_app_notifications` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `user_id` bigint NOT NULL,
  `event_key` varchar(191) NOT NULL,
  `type` varchar(24) NOT NULL,
  `title` varchar(120) NOT NULL,
  `body` varchar(500) NOT NULL,
  `created_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `read_at` datetime(3) DEFAULT NULL,
  `dismissed_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_in_app_user_event` (`user_id`,`event_key`),
  KEY `idx_in_app_user_time` (`user_id`,`created_at`),
  CONSTRAINT `fk_in_app_notification_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `push_delivery_attempts` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `event_id` varchar(191) NOT NULL,
  `occurrence_id` bigint DEFAULT NULL,
  `medication_id` bigint DEFAULT NULL,
  `schedule_version` bigint NOT NULL DEFAULT '0',
  `user_id` bigint NOT NULL,
  `subscription_id` int NOT NULL,
  `event_type` varchar(16) NOT NULL DEFAULT 'REMINDER',
  `event_created_at` datetime(3) DEFAULT NULL,
  `scheduled_at` datetime(3) DEFAULT NULL,
  `attempted_at` datetime(3) NOT NULL,
  `provider_status` smallint DEFAULT NULL,
  `outcome` varchar(32) NOT NULL,
  `processing_lag_ms` int NOT NULL DEFAULT '0',
  `delivery_latency_ms` int NOT NULL DEFAULT '0',
  `retry_count` int NOT NULL DEFAULT '0',
  `next_attempt_at` datetime(3) DEFAULT NULL,
  `error_category` varchar(100) DEFAULT NULL,
  `claim_token` varchar(64) DEFAULT NULL,
  `claim_version` bigint NOT NULL DEFAULT '0',
  `lease_expires_at` datetime(3) DEFAULT NULL,
  `dispatch_started_at` datetime(3) DEFAULT NULL,
  `uncertain_at` datetime(3) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_delivery_event_subscription` (`event_id`,`subscription_id`),
  KEY `idx_push_attempt_event` (`event_id`),
  KEY `idx_push_attempt_user_time` (`user_id`,`attempted_at`),
  KEY `idx_push_attempt_recovery` (`outcome`,`lease_expires_at`),
  KEY `fk_delivery_occurrence` (`occurrence_id`),
  KEY `fk_delivery_medication` (`medication_id`),
  KEY `fk_delivery_subscription` (`subscription_id`),
  CONSTRAINT `fk_delivery_medication` FOREIGN KEY (`medication_id`) REFERENCES `medications` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_delivery_occurrence` FOREIGN KEY (`occurrence_id`) REFERENCES `dose_occurrences` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_delivery_subscription` FOREIGN KEY (`subscription_id`) REFERENCES `push_subscriptions` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_delivery_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `streak_dose_history` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `user_id` bigint NOT NULL,
  `source_occurrence_id` bigint NOT NULL,
  `medication_id` bigint NOT NULL,
  `medication_name` varchar(255) NOT NULL,
  `dosage` varchar(255) DEFAULT NULL,
  `schedule_version` bigint NOT NULL,
  `local_date` date NOT NULL,
  `local_time` time NOT NULL,
  `time_zone` varchar(64) NOT NULL,
  `final_state` varchar(16) NOT NULL,
  `taken_at` datetime(3) DEFAULT NULL,
  `archived_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_streak_history_occurrence` (`source_occurrence_id`),
  KEY `idx_streak_history_user_date` (`user_id`,`local_date`),
  CONSTRAINT `fk_streak_history_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `chk_streak_history_state` CHECK ((`final_state` in (_utf8mb4'TAKEN',_utf8mb4'MISSED',_utf8mb4'SKIPPED',_utf8mb4'PENDING')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `streak_legacy_evidence` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `user_id` bigint NOT NULL,
  `source_log_id` bigint NOT NULL,
  `medication_id` bigint NOT NULL,
  `medication_name` varchar(255) NOT NULL,
  `local_date` date NOT NULL,
  `local_time` time NOT NULL,
  `recorded_state` varchar(16) NOT NULL,
  `time_zone` varchar(64) NOT NULL,
  `archived_at` datetime(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_streak_legacy_log` (`source_log_id`),
  KEY `idx_streak_legacy_user_date` (`user_id`,`local_date`),
  CONSTRAINT `fk_streak_legacy_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `chk_streak_legacy_state` CHECK ((`recorded_state` in (_utf8mb4'TAKEN',_utf8mb4'MISSED',_utf8mb4'SKIPPED',_utf8mb4'PENDING')))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS `vital_records` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `blood_sugar` double DEFAULT NULL,
  `bp_diastolic` int DEFAULT NULL,
  `bp_systolic` int DEFAULT NULL,
  `heart_rate` int DEFAULT NULL,
  `notes` varchar(500) DEFAULT NULL,
  `recorded_at` datetime(6) NOT NULL,
  `temperature` double DEFAULT NULL,
  `user_id` bigint NOT NULL,
  `weight` double DEFAULT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE IF NOT EXISTS ai_conversations (
    id VARCHAR(64) PRIMARY KEY,
    user_id BIGINT NOT NULL,
    title VARCHAR(255) NOT NULL DEFAULT 'New Conversation',
    summary TEXT NULL,
    active_topic VARCHAR(255) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_ai_conversations_user (user_id, updated_at),
    CONSTRAINT fk_ai_conversations_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_messages (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    conversation_id VARCHAR(64) NOT NULL,
    user_id BIGINT NOT NULL,
    role VARCHAR(32) NOT NULL,
    content MEDIUMTEXT NOT NULL,
    intent VARCHAR(64) NULL,
    active_topic VARCHAR(255) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_ai_messages_conv (conversation_id, created_at),
    INDEX idx_ai_messages_user (user_id, created_at),
    CONSTRAINT fk_ai_messages_conv FOREIGN KEY (conversation_id) REFERENCES ai_conversations(id) ON DELETE CASCADE,
    CONSTRAINT fk_ai_messages_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS emergency_sharing_settings (
  user_id BIGINT NOT NULL PRIMARY KEY,
  caregiver_relationship_id BIGINT UNSIGNED NULL,
  auto_alerts_enabled TINYINT(1) NOT NULL DEFAULT 0,
  share_location TINYINT(1) NOT NULL DEFAULT 0,
  consent_created_at DATETIME(3) NULL,
  consent_updated_at DATETIME(3) NULL,
  consent_version SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  CONSTRAINT fk_emergency_settings_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_emergency_settings_relationship FOREIGN KEY (caregiver_relationship_id) REFERENCES caregiver_relationships(id) ON DELETE SET NULL,
  CONSTRAINT chk_emergency_settings_flags CHECK (auto_alerts_enabled IN (0,1) AND share_location IN (0,1))
);

CREATE TABLE IF NOT EXISTS emergency_events (
  id CHAR(36) NOT NULL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  conversation_id VARCHAR(128) NOT NULL,
  relationship_id BIGINT UNSIGNED NULL,
  trigger_source VARCHAR(16) NOT NULL DEFAULT 'AI',
  status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
  share_location TINYINT(1) NOT NULL DEFAULT 0,
  latitude DECIMAL(9,6) NULL,
  longitude DECIMAL(9,6) NULL,
  accuracy_m DECIMAL(8,2) NULL,
  location_note VARCHAR(160) NULL,
  location_updated_at DATETIME(3) NULL,
  sharing_expires_at DATETIME(3) NULL,
  resolved_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_emergency_conversation (user_id, conversation_id),
  KEY idx_emergency_user_created (user_id, created_at),
  KEY idx_emergency_status_expiry (status,sharing_expires_at),
  CONSTRAINT fk_emergency_event_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_emergency_event_relationship FOREIGN KEY (relationship_id) REFERENCES caregiver_relationships(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS emergency_delivery_attempts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id CHAR(36) NOT NULL,
  subscription_id INT NOT NULL,
  outcome ENUM('CLAIMED','ACCEPTED','RETRY','FAILED','EXPIRED','UNCERTAIN') NOT NULL,
  attempt_count INT UNSIGNED NOT NULL DEFAULT 1,
  provider_status SMALLINT UNSIGNED NULL,
  dispatch_started_at DATETIME(3) NULL,
  lease_expires_at DATETIME(3) NULL,
  next_attempt_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_emergency_delivery (event_id, subscription_id),
  KEY idx_emergency_retry (outcome, next_attempt_at),
  CONSTRAINT fk_emergency_attempt_event FOREIGN KEY (event_id) REFERENCES emergency_events(id) ON DELETE CASCADE,
  CONSTRAINT fk_emergency_attempt_subscription FOREIGN KEY (subscription_id) REFERENCES push_subscriptions(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS emergency_email_attempts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event_id CHAR(36) NOT NULL,
  caregiver_user_id BIGINT NOT NULL,
  outcome VARCHAR(16) NOT NULL DEFAULT 'CLAIMED',
  attempt_count SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  provider_status SMALLINT UNSIGNED NULL,
  dispatch_started_at DATETIME(3) NULL,
  next_attempt_at DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_emergency_email (event_id,caregiver_user_id),
  KEY idx_emergency_email_retry (outcome,next_attempt_at),
  CONSTRAINT fk_emergency_email_event FOREIGN KEY (event_id) REFERENCES emergency_events(id) ON DELETE CASCADE,
  CONSTRAINT fk_emergency_email_caregiver FOREIGN KEY (caregiver_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS emergency_caregiver_responses (
  event_id CHAR(36) NOT NULL,
  caregiver_user_id BIGINT NOT NULL,
  status VARCHAR(16) NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (event_id,caregiver_user_id),
  CONSTRAINT fk_emergency_response_event FOREIGN KEY (event_id) REFERENCES emergency_events(id) ON DELETE CASCADE,
  CONSTRAINT fk_emergency_response_caregiver FOREIGN KEY (caregiver_user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS emergency_medical_profiles (
  user_id BIGINT NOT NULL PRIMARY KEY,
  allergies VARCHAR(500) NULL,
  medications VARCHAR(500) NULL,
  conditions VARCHAR(500) NULL,
  blood_group VARCHAR(8) NULL,
  notes VARCHAR(500) NULL,
  share_with_caregivers TINYINT(1) NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_emergency_profile_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS water_intake_preferences (
  user_id BIGINT NOT NULL PRIMARY KEY,
  daily_goal_ml SMALLINT UNSIGNED NOT NULL DEFAULT 2000,
  clinician_limit TINYINT(1) NOT NULL DEFAULT 0,
  reminders_enabled TINYINT(1) NOT NULL DEFAULT 0,
  interval_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 180,
  wake_start TIME NOT NULL DEFAULT '07:00:00',
  wake_end TIME NOT NULL DEFAULT '21:00:00',
  quiet_start TIME NOT NULL DEFAULT '00:00:00',
  quiet_end TIME NOT NULL DEFAULT '00:00:00',
  paused_local_date DATE NULL,
  snoozed_until DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_water_pref_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_water_pref_goal CHECK (daily_goal_ml BETWEEN 50 AND 6000),
  CONSTRAINT chk_water_pref_interval CHECK (interval_minutes IN (60,120,180,240))
);

CREATE TABLE IF NOT EXISTS water_intake_entries (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  amount_ml SMALLINT UNSIGNED NOT NULL,
  logged_at DATETIME(3) NOT NULL,
  local_date DATE NOT NULL,
  time_zone VARCHAR(64) NOT NULL,
  request_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_water_request (user_id,request_id),
  KEY idx_water_user_day (user_id,local_date,logged_at),
  CONSTRAINT fk_water_entry_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT chk_water_amount CHECK (amount_ml BETWEEN 1 AND 2000)
);

CREATE TABLE IF NOT EXISTS water_reminder_dispatches (
  user_id BIGINT NOT NULL,
  subscription_id INT NOT NULL,
  local_date DATE NOT NULL,
  local_time TIME NOT NULL,
  outcome VARCHAR(16) NOT NULL DEFAULT 'CLAIMED',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  attempt_count INT NOT NULL DEFAULT 1,
  next_attempt_at DATETIME(3) NULL,
  lease_expires_at DATETIME(3) NULL,
  dispatch_started_at DATETIME(3) NULL,
  provider_status INT NULL,
  PRIMARY KEY (user_id,subscription_id,local_date,local_time),
  KEY idx_water_dispatch_date (local_date),
  KEY idx_water_dispatch_retry (outcome,next_attempt_at),
  CONSTRAINT fk_water_dispatch_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_water_dispatch_sub FOREIGN KEY (subscription_id) REFERENCES push_subscriptions(id) ON DELETE CASCADE,
  CONSTRAINT chk_water_dispatch_outcome CHECK (outcome IN ('CLAIMED','SENT','FAILED','UNCERTAIN'))
);
