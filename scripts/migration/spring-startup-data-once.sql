-- Apply once before starting a Spring deployment that contains legacy NULL terms rows.
-- Existing plaintext passwords are upgraded by AuthController on successful login.
UPDATE users SET accepted_terms = FALSE WHERE accepted_terms IS NULL;
