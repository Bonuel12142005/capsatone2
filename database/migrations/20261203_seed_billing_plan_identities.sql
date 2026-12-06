-- Catalog identities only. Insert-ignore matches existing seed conventions
-- and preserves existing display names and availability on replay.
INSERT IGNORE INTO `billing_plans` (`code`, `display_name`) VALUES
  ('free', 'Free'),
  ('basic_pro', 'Basic/Pro'),
  ('premium_business', 'Premium/Business');
