CREATE TABLE entry_migrations (
  config_id UUID PRIMARY KEY REFERENCES vpn_configs(id) ON DELETE CASCADE,
  old_server VARCHAR(32) NOT NULL,
  old_client VARCHAR(64) NOT NULL,
  new_server VARCHAR(32) NOT NULL,
  new_client VARCHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- A subscription ending, being deleted or revoked also retires its secondary credential.
CREATE FUNCTION maintain_entry_overlap() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  m entry_migrations%ROWTYPE;
BEGIN
  SELECT * INTO m FROM entry_migrations WHERE config_id = OLD.id;
  IF NOT FOUND THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.status = 'active' AND NEW.revoked_at IS NULL THEN
    IF (NEW.server_key, NEW.client_name) <> (OLD.server_key, OLD.client_name)
       AND (NEW.server_key, NEW.client_name) <> (m.new_server, m.new_client) THEN
      RAISE EXCEPTION 'Confirm the pending OpenVPN entry change first';
    END IF;
    RETURN NEW;
  END IF;
  INSERT INTO pending_revocations(config_id, server_key, client_name, scheduled_at)
    SELECT OLD.id, s, c, now()
    FROM (VALUES (m.old_server, m.old_client), (m.new_server, m.new_client)) AS endpoints(s,c)
    WHERE TG_OP = 'DELETE' OR (s,c) <> (OLD.server_key, OLD.client_name)
    ON CONFLICT (server_key, client_name) DO NOTHING;
  DELETE FROM entry_migrations WHERE config_id = OLD.id;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER maintain_entry_overlap BEFORE DELETE OR UPDATE OF status, revoked_at, server_key, client_name
  ON vpn_configs FOR EACH ROW EXECUTE FUNCTION maintain_entry_overlap();
