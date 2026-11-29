CREATE TABLE IF NOT EXISTS `ai_retrain_jobs` (
  `job_id` CHAR(32) NOT NULL,
  `status` ENUM('Queued','Running','Evaluating','Completed','Failed','Interrupted') NOT NULL,
  `validation` VARCHAR(32) NOT NULL DEFAULT 'pending',
  `activation` VARCHAR(32) NOT NULL DEFAULT 'not_activated',
  `candidate_dir` VARCHAR(512) NOT NULL,
  `metrics_json` JSON NULL,
  `diagnostic` VARCHAR(4000) NULL,
  `created_at` DATETIME(6) NOT NULL,
  `started_at` DATETIME(6) NULL,
  `completed_at` DATETIME(6) NULL,
  `updated_at` DATETIME(6) NOT NULL,
  PRIMARY KEY (`job_id`),
  KEY `idx_ai_retrain_status_updated` (`status`, `updated_at`)
) ENGINE=InnoDB;
