-- Read-only structural check; expected: 3 tables, 7 foreign keys and 7 CHECK constraints.
SELECT (SELECT COUNT(*) FROM information_schema.tables WHERE table_schema=DATABASE() AND table_name IN ('medicine_tracking','medicine_stock_transactions','medicine_refill_reminders')) AS stock_tables,
  (SELECT COUNT(*) FROM information_schema.referential_constraints WHERE constraint_schema=DATABASE() AND table_name IN ('medicine_tracking','medicine_stock_transactions','medicine_refill_reminders')) AS foreign_keys,
  (SELECT COUNT(*) FROM information_schema.check_constraints WHERE constraint_schema=DATABASE() AND constraint_name LIKE 'chk_medicine_%') AS stock_checks;
SELECT table_name,constraint_name,delete_rule FROM information_schema.referential_constraints
  WHERE constraint_schema=DATABASE() AND table_name IN ('medicine_tracking','medicine_stock_transactions','medicine_refill_reminders')
  ORDER BY table_name,constraint_name;
