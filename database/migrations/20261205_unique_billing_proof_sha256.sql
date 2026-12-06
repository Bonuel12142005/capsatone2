-- The migration runner checks for duplicate SHA-256 values before applying this index.
-- ALTER TABLE fails atomically if a duplicate is introduced after that preflight.
ALTER TABLE `billing_payment_proofs`
  ADD UNIQUE KEY `uq_bill_proof_sha256` (`sha256`);
