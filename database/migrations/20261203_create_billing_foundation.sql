-- Billing foundation only. Apply explicitly. No payment or entitlement activation.
CREATE TABLE IF NOT EXISTS `billing_plans` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `code` VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `display_name` VARCHAR(100) NOT NULL,
  `is_available` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_billing_plan_code` (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_plan_versions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `plan_id` BIGINT UNSIGNED NOT NULL,
  `version_no` INT UNSIGNED NOT NULL,
  `billing_interval` ENUM('monthly','yearly') NOT NULL,
  `price_minor` BIGINT UNSIGNED DEFAULT NULL,
  `currency` CHAR(3) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  `scan_limit` INT UNSIGNED DEFAULT NULL,
  `quota_window` ENUM('monthly','term') DEFAULT NULL,
  `entitlements_json` JSON DEFAULT NULL,
  `is_available` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_billing_plan_version` (`plan_id`, `billing_interval`, `version_no`),
  CONSTRAINT `fk_bill_version_plan` FOREIGN KEY (`plan_id`) REFERENCES `billing_plans` (`id`),
  CONSTRAINT `ck_bill_version_available` CHECK (`is_available` = 0 OR
    (`price_minor` IS NOT NULL AND `currency` IS NOT NULL AND `scan_limit` IS NOT NULL
     AND `quota_window` IS NOT NULL AND `entitlements_json` IS NOT NULL
     AND JSON_TYPE(`entitlements_json`) = 'OBJECT'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_accounts` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `user_id` INT DEFAULT NULL,
  `state_version` BIGINT UNSIGNED NOT NULL DEFAULT 0,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_billing_account_user` (`user_id`),
  CONSTRAINT `fk_bill_account_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_change_requests` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` BIGINT UNSIGNED NOT NULL,
  `requested_plan_version_id` BIGINT UNSIGNED DEFAULT NULL,
  `request_type` ENUM('subscribe','renew','upgrade','downgrade','cancel') NOT NULL,
  `status` ENUM('pending','scheduled','applied','cancelled','rejected') NOT NULL DEFAULT 'pending',
  `expected_account_version` BIGINT UNSIGNED NOT NULL,
  `effective_at` DATETIME(6) DEFAULT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_bill_change_account_plan` (`account_id`, `id`, `requested_plan_version_id`),
  KEY `idx_bill_change_status` (`account_id`, `status`, `created_at`),
  CONSTRAINT `fk_bill_change_account` FOREIGN KEY (`account_id`) REFERENCES `billing_accounts` (`id`),
  CONSTRAINT `fk_bill_change_version` FOREIGN KEY (`requested_plan_version_id`) REFERENCES `billing_plan_versions` (`id`),
  CONSTRAINT `ck_bill_change_target` CHECK ((`request_type` = 'cancel' AND `requested_plan_version_id` IS NULL)
    OR (`request_type` <> 'cancel' AND `requested_plan_version_id` IS NOT NULL))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_payment_methods` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `rail` ENUM('gcash','bank_transfer') NOT NULL,
  `reference_namespace` VARBINARY(64) NOT NULL,
  `version_no` INT UNSIGNED NOT NULL,
  `display_name` VARCHAR(100) NOT NULL,
  `instructions` TEXT DEFAULT NULL,
  `is_available` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_bill_method_version` (`rail`, `reference_namespace`, `version_no`),
  UNIQUE KEY `uq_bill_method_ref_scope` (`id`, `rail`, `reference_namespace`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_payment_intents` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` BIGINT UNSIGNED NOT NULL,
  `change_request_id` BIGINT UNSIGNED NOT NULL,
  `plan_version_id` BIGINT UNSIGNED NOT NULL,
  `payment_method_id` BIGINT UNSIGNED NOT NULL,
  `amount_minor` BIGINT UNSIGNED NOT NULL,
  `currency` CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `expires_at` DATETIME(6) NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_bill_intent_owner_method` (`id`, `account_id`, `payment_method_id`),
  KEY `idx_bill_intent_account_expiry` (`account_id`, `expires_at`),
  CONSTRAINT `fk_bill_intent_change` FOREIGN KEY (`account_id`, `change_request_id`, `plan_version_id`) REFERENCES `billing_change_requests` (`account_id`, `id`, `requested_plan_version_id`),
  CONSTRAINT `fk_bill_intent_version` FOREIGN KEY (`plan_version_id`) REFERENCES `billing_plan_versions` (`id`),
  CONSTRAINT `fk_bill_intent_method` FOREIGN KEY (`payment_method_id`) REFERENCES `billing_payment_methods` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_payments` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` BIGINT UNSIGNED NOT NULL,
  `intent_id` BIGINT UNSIGNED NOT NULL,
  `payment_method_id` BIGINT UNSIGNED NOT NULL,
  `rail` ENUM('gcash','bank_transfer') NOT NULL,
  `reference_namespace` VARBINARY(64) NOT NULL,
  `reference_normalized` VARBINARY(128) NOT NULL,
  `status` ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending',
  `reviewer_user_id` INT DEFAULT NULL,
  `decided_at` DATETIME(6) DEFAULT NULL,
  `decision_reason` VARCHAR(500) DEFAULT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_bill_payment_intent` (`intent_id`),
  UNIQUE KEY `uq_bill_payment_reference` (`rail`, `reference_namespace`, `reference_normalized`),
  UNIQUE KEY `uq_bill_payment_account_id` (`account_id`, `id`),
  KEY `idx_bill_payment_queue` (`status`, `created_at`, `id`),
  KEY `idx_bill_payment_decided` (`status`, `decided_at`),
  CONSTRAINT `fk_bill_payment_intent` FOREIGN KEY (`intent_id`, `account_id`, `payment_method_id`) REFERENCES `billing_payment_intents` (`id`, `account_id`, `payment_method_id`),
  CONSTRAINT `fk_bill_payment_scope` FOREIGN KEY (`payment_method_id`, `rail`, `reference_namespace`) REFERENCES `billing_payment_methods` (`id`, `rail`, `reference_namespace`),
  CONSTRAINT `fk_bill_payment_reviewer` FOREIGN KEY (`reviewer_user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `ck_bill_payment_decision` CHECK (
    (`status` = 'pending' AND `decided_at` IS NULL)
    OR (`status` IN ('approved','rejected') AND `decided_at` IS NOT NULL)),
  CONSTRAINT `ck_bill_payment_rejection` CHECK (`status` <> 'rejected' OR
    (`decision_reason` IS NOT NULL AND CHAR_LENGTH(TRIM(`decision_reason`)) > 0)),
  CONSTRAINT `ck_bill_payment_ref` CHECK (OCTET_LENGTH(`reference_normalized`) > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_payment_proofs` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `payment_id` BIGINT UNSIGNED NOT NULL,
  `proof_version` INT UNSIGNED NOT NULL,
  `object_key` VARBINARY(255) NOT NULL,
  `sha256` BINARY(32) NOT NULL,
  `mime_type` VARCHAR(80) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `size_bytes` BIGINT UNSIGNED NOT NULL,
  `validation_status` ENUM('pending','validated','rejected') NOT NULL DEFAULT 'pending',
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_bill_proof_version` (`payment_id`, `proof_version`),
  UNIQUE KEY `uq_bill_proof_object` (`object_key`),
  UNIQUE KEY `uq_bill_proof_sha256` (`sha256`),
  CONSTRAINT `fk_bill_proof_payment` FOREIGN KEY (`payment_id`) REFERENCES `billing_payments` (`id`),
  CONSTRAINT `ck_bill_proof_size` CHECK (`size_bytes` > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_subscription_terms` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` BIGINT UNSIGNED NOT NULL,
  `payment_id` BIGINT UNSIGNED NOT NULL,
  `starts_at` DATETIME(6) NOT NULL,
  `expires_at` DATETIME(6) NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_bill_term_payment` (`payment_id`),
  KEY `idx_bill_term_period` (`account_id`, `starts_at`, `expires_at`),
  CONSTRAINT `fk_bill_term_payment` FOREIGN KEY (`account_id`, `payment_id`) REFERENCES `billing_payments` (`account_id`, `id`),
  CONSTRAINT `ck_bill_term_period` CHECK (`expires_at` > `starts_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_usage_windows` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` BIGINT UNSIGNED NOT NULL,
  `starts_at` DATETIME(6) NOT NULL,
  `ends_at` DATETIME(6) NOT NULL,
  `scan_limit` INT UNSIGNED DEFAULT NULL,
  `reserved_scans` INT UNSIGNED NOT NULL DEFAULT 0,
  `used_scans` INT UNSIGNED NOT NULL DEFAULT 0,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_bill_window_period` (`account_id`, `starts_at`, `ends_at`),
  UNIQUE KEY `uq_bill_window_account_id` (`account_id`, `id`),
  CONSTRAINT `fk_bill_window_account` FOREIGN KEY (`account_id`) REFERENCES `billing_accounts` (`id`),
  CONSTRAINT `ck_bill_window_period` CHECK (`ends_at` > `starts_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_usage_requests` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` BIGINT UNSIGNED NOT NULL,
  `usage_window_id` BIGINT UNSIGNED NOT NULL,
  `request_id` VARBINARY(128) NOT NULL,
  `scan_id` INT DEFAULT NULL,
  `status` ENUM('reserved','consumed','released') NOT NULL DEFAULT 'reserved',
  `reservation_expires_at` DATETIME(6) NOT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_bill_usage_request` (`account_id`, `request_id`),
  KEY `idx_bill_usage_recovery` (`status`, `reservation_expires_at`),
  CONSTRAINT `fk_bill_usage_window` FOREIGN KEY (`account_id`, `usage_window_id`) REFERENCES `billing_usage_windows` (`account_id`, `id`),
  CONSTRAINT `fk_bill_usage_scan` FOREIGN KEY (`scan_id`) REFERENCES `scan_history` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `billing_audit_events` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `account_id` BIGINT UNSIGNED DEFAULT NULL,
  `actor_user_id` INT DEFAULT NULL,
  `event_type` VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `entity_type` VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `entity_id` BIGINT UNSIGNED NOT NULL,
  `request_id` VARBINARY(128) DEFAULT NULL,
  `details_json` JSON DEFAULT NULL,
  `created_at` DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  KEY `idx_bill_audit_account` (`account_id`, `created_at`, `id`),
  KEY `idx_bill_audit_entity` (`entity_type`, `entity_id`, `created_at`),
  CONSTRAINT `fk_bill_audit_account` FOREIGN KEY (`account_id`) REFERENCES `billing_accounts` (`id`),
  CONSTRAINT `fk_bill_audit_actor` FOREIGN KEY (`actor_user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
