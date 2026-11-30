-- Short-lived server-side state for the ID-independent extension OAuth bridge.
-- Apply explicitly in a disposable/staging database before enabling the flow.
CREATE TABLE IF NOT EXISTS `google_extension_oauth_transactions` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `flow_id` CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `extension_id` CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Message-routing address only; never an authentication factor',
  `state_hash` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `nonce` CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `pkce_verifier_ciphertext` VARBINARY(512) DEFAULT NULL,
  `browser_binding_hash` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `proof_hash` CHAR(43) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  `handoff_hash` CHAR(64) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  `user_id` INT DEFAULT NULL,
  `status` ENUM('pending','processing','ready','consumed','cancelled','failed') NOT NULL,
  `expires_at` DATETIME NOT NULL,
  `handoff_expires_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL,
  `consumed_at` DATETIME DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_google_ext_oauth_flow` (`flow_id`),
  UNIQUE KEY `uq_google_ext_oauth_state` (`state_hash`),
  UNIQUE KEY `uq_google_ext_oauth_handoff` (`handoff_hash`),
  KEY `idx_google_ext_oauth_expiry` (`expires_at`),
  KEY `idx_google_ext_oauth_user` (`user_id`),
  CONSTRAINT `fk_google_ext_oauth_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
