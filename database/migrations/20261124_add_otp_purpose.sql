-- Repeat-safe companion to 20261124_add_otp_purpose.php.
-- Run with the target database selected. Existing rows keep the default registration purpose.
-- Drift branches deliberately reference an invalid identifier so SQL clients stop without repair.
SET @echotrace_otp_schema = DATABASE();
SET @echotrace_otp_table_exists = (SELECT COUNT(*) FROM information_schema.TABLES
  WHERE TABLE_SCHEMA=@echotrace_otp_schema AND TABLE_NAME='email_verification_challenges');
SET @echotrace_otp_table_check = IF(@echotrace_otp_table_exists=1,'DO 0',
  'SELECT * FROM `__echotrace_missing_email_verification_challenges__` LIMIT 0');
PREPARE echotrace_otp_stmt FROM @echotrace_otp_table_check;
EXECUTE echotrace_otp_stmt;
DEALLOCATE PREPARE echotrace_otp_stmt;

SET @echotrace_otp_column_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=@echotrace_otp_schema AND TABLE_NAME='email_verification_challenges' AND COLUMN_NAME='purpose');
SET @echotrace_otp_column_valid = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=@echotrace_otp_schema AND TABLE_NAME='email_verification_challenges' AND COLUMN_NAME='purpose'
    AND LOWER(COLUMN_TYPE)='enum(''registration'',''login'')' AND IS_NULLABLE='NO' AND COLUMN_DEFAULT='registration');
SET @echotrace_otp_column_action = CASE
  WHEN @echotrace_otp_column_exists=0 THEN 'ALTER TABLE email_verification_challenges ADD COLUMN purpose ENUM(''registration'',''login'') NOT NULL DEFAULT ''registration'' AFTER user_id'
  WHEN @echotrace_otp_column_valid=1 THEN 'DO 0'
  ELSE 'SELECT `__echotrace_otp_purpose_schema_drift__` FROM email_verification_challenges LIMIT 0'
END;
PREPARE echotrace_otp_stmt FROM @echotrace_otp_column_action;
EXECUTE echotrace_otp_stmt;
DEALLOCATE PREPARE echotrace_otp_stmt;

SET @echotrace_otp_index_exists = (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA=@echotrace_otp_schema AND TABLE_NAME='email_verification_challenges' AND INDEX_NAME='idx_user_purpose_active');
SET @echotrace_otp_index_valid = (SELECT COUNT(*) FROM (SELECT INDEX_NAME,MIN(NON_UNIQUE) AS min_non_unique,
  MAX(NON_UNIQUE) AS max_non_unique,COUNT(*) AS part_count,
  GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ',') AS indexed_columns
  FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=@echotrace_otp_schema
    AND TABLE_NAME='email_verification_challenges' AND INDEX_NAME='idx_user_purpose_active' GROUP BY INDEX_NAME) AS otp_idx
  WHERE min_non_unique=1 AND max_non_unique=1 AND part_count=5
    AND indexed_columns='user_id,purpose,is_used,is_invalidated,expires_at');
SET @echotrace_otp_index_action = CASE
  WHEN @echotrace_otp_index_exists=0 THEN 'CREATE INDEX idx_user_purpose_active ON email_verification_challenges (user_id,purpose,is_used,is_invalidated,expires_at)'
  WHEN @echotrace_otp_index_valid=1 THEN 'DO 0'
  ELSE 'SELECT `__echotrace_otp_index_schema_drift__` FROM email_verification_challenges LIMIT 0'
END;
PREPARE echotrace_otp_stmt FROM @echotrace_otp_index_action;
EXECUTE echotrace_otp_stmt;
DEALLOCATE PREPARE echotrace_otp_stmt;
