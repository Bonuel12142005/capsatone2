-- Preserve billing reviewer and audit actor identity on user deletion.
ALTER TABLE `billing_payments`
  DROP FOREIGN KEY `fk_bill_payment_reviewer`;
ALTER TABLE `billing_payments`
  ADD CONSTRAINT `fk_bill_payment_reviewer` FOREIGN KEY (`reviewer_user_id`)
    REFERENCES `users` (`id`) ON DELETE RESTRICT;

ALTER TABLE `billing_audit_events`
  DROP FOREIGN KEY `fk_bill_audit_actor`;
ALTER TABLE `billing_audit_events`
  ADD CONSTRAINT `fk_bill_audit_actor` FOREIGN KEY (`actor_user_id`)
    REFERENCES `users` (`id`) ON DELETE RESTRICT;
