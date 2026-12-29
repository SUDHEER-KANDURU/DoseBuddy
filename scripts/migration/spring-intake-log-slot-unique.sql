-- Inspect and resolve any existing duplicate slots before applying the ALTER.
-- Keep the clinically correct final status; do not delete rows automatically.
SELECT marker_user_id, medication_id, `date`, `time`, COUNT(*) AS duplicates
FROM intake_logs
WHERE marker_user_id IS NOT NULL AND medication_id IS NOT NULL
  AND `date` IS NOT NULL AND `time` IS NOT NULL
GROUP BY marker_user_id, medication_id, `date`, `time`
HAVING COUNT(*) > 1;

-- Run this statement only after the query above returns no rows.
ALTER TABLE intake_logs
  ADD UNIQUE KEY uq_intake_logs_slot (marker_user_id, medication_id, `date`, `time`);
