CREATE TABLE flow (
  key text PRIMARY KEY,
  name text NOT NULL,
  current_version integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE flow_version (
  flow_key text NOT NULL REFERENCES flow (key) DEFERRABLE INITIALLY DEFERRED,
  version integer NOT NULL,
  files jsonb NOT NULL,
  checksum text NOT NULL,
  published_by text NOT NULL,
  published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (flow_key, version)
);

CREATE FUNCTION refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'A row in % cannot be changed or deleted', TG_TABLE_NAME;
END $$;

CREATE TRIGGER flow_version_is_final BEFORE UPDATE OR DELETE ON flow_version
  FOR EACH ROW EXECUTE FUNCTION refuse_change();

CREATE TABLE email (
  message_id text PRIMARY KEY,
  sender text NOT NULL,
  content jsonb NOT NULL,
  stored_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE run (
  id uuid PRIMARY KEY,
  flow_key text NOT NULL,
  version integer NOT NULL,
  state text NOT NULL CHECK (state IN ('queued', 'running', 'waiting', 'needs_attention', 'completed', 'cancelled')),
  current_step text NOT NULL,
  -- Trigger, replies, step outputs and position. Saved together with every step.
  data jsonb NOT NULL,
  outcome text,
  attention text,
  trigger_message_id text UNIQUE REFERENCES email (message_id),
  -- Not before this moment may a worker take a queued run.
  ready_at timestamptz NOT NULL DEFAULT now(),
  lease_owner text,
  lease_until timestamptz,
  fence bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (flow_key, version) REFERENCES flow_version (flow_key, version)
);
CREATE INDEX run_ready ON run (ready_at) WHERE state = 'queued';
CREATE INDEX run_leased ON run (lease_until) WHERE state = 'running';

CREATE TABLE step_run (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES run (id) ON DELETE CASCADE,
  step text NOT NULL,
  visit integer NOT NULL,
  attempt integer NOT NULL,
  status text NOT NULL DEFAULT 'started'
    CHECK (status IN ('started', 'waiting', 'succeeded', 'failed', 'interrupted', 'cancelled')),
  input jsonb,
  output jsonb,
  error text,
  model text,
  tokens integer,
  skills jsonb,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  UNIQUE (run_id, step, visit, attempt)
);

CREATE TABLE tool_call (
  step_run_id bigint NOT NULL REFERENCES step_run (id) ON DELETE CASCADE,
  number integer NOT NULL,
  tool text NOT NULL,
  effect text,
  status text NOT NULL DEFAULT 'started' CHECK (status IN ('started', 'succeeded', 'failed', 'refused')),
  input jsonb,
  output jsonb,
  error text,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  PRIMARY KEY (step_run_id, number)
);

CREATE TABLE wait (
  id uuid PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES run (id) ON DELETE CASCADE,
  step text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('email_reply', 'connection_event', 'approval')),
  sender text,
  connection text,
  correlation text,
  deadline timestamptz,
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'timed_out', 'cancelled')),
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
CREATE UNIQUE INDEX wait_one_open_per_run ON wait (run_id) WHERE state = 'open';
CREATE INDEX wait_event ON wait (connection, correlation) WHERE state = 'open';
CREATE INDEX wait_deadline ON wait (deadline) WHERE state = 'open';

CREATE TABLE approval (
  wait_id uuid PRIMARY KEY REFERENCES wait (id) ON DELETE CASCADE,
  assignees text[] NOT NULL,
  show jsonb NOT NULL,
  options text[] NOT NULL,
  choice text,
  decided_by text,
  comment text,
  decided_at timestamptz
);

CREATE TABLE connection_event (
  connection text NOT NULL,
  event_id text NOT NULL,
  correlation text NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  used_by uuid REFERENCES wait (id) ON DELETE SET NULL,
  PRIMARY KEY (connection, event_id)
);
CREATE INDEX connection_event_unused ON connection_event (connection, correlation) WHERE used_by IS NULL;

CREATE TABLE outbound_email (
  key text PRIMARY KEY,
  run_id uuid NOT NULL REFERENCES run (id) ON DELETE CASCADE,
  message_id text NOT NULL,
  recipient text NOT NULL,
  subject text NOT NULL,
  body text NOT NULL,
  sent_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbound_email_message ON outbound_email (message_id);

CREATE TABLE audit_event (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  person text NOT NULL,
  action text NOT NULL,
  subject text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'
);
CREATE TRIGGER audit_event_is_final BEFORE UPDATE OR DELETE ON audit_event
  FOR EACH ROW EXECUTE FUNCTION refuse_change();
