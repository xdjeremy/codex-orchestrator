-- v0.2 paired credentials before scheduling a separate repository access check.
-- Completing that pairing is sufficient to dispatch to an existing Cloud environment.
UPDATE rakazo_projects
SET binding = jsonb_build_object('repository', registration->'repository', 'cloudEnvironment', registration->'cloudEnvironment'),
    registration_error = NULL,
    next_registration_check = NULL,
    registration_check_token = NULL
WHERE registration IS NOT NULL AND binding IS NULL AND enrollment_packet IS NOT NULL;
