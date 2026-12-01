-- FinalFixUpdate: full reset of Asad MD's saved state.
-- Run this in Neon's SQL editor (console.neon.tech -> your project -> SQL Editor).
-- Safely skips any table that doesn't exist yet.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'asadmd_auth',              -- WhatsApp login/session
    'asadmd_messages',          -- saved texts
    'asadmd_schedules',         -- pending +Schedule messages
    'asadmd_settings',          -- prefix / schedule timing
    'asadmd_devices',           -- linked-device list
    'asadmd_device_auth',       -- linked devices' logins
    'asadmd_device_messages'    -- linked devices' saved texts
  ]
  LOOP
    IF to_regclass(t) IS NOT NULL THEN
      EXECUTE format('TRUNCATE TABLE %I', t);
      RAISE NOTICE 'Cleared %', t;
    END IF;
  END LOOP;
END $$;
