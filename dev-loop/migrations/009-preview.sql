-- A single preview slot per installation, independent of PR assignments.
-- The request is a validated projection of the authorization and target.
CREATE TABLE public.preview_runs (
  run_id text PRIMARY KEY,
  request_id text NOT NULL UNIQUE,
  permission_id text NOT NULL UNIQUE,
  restore_id text NOT NULL,
  launcher text NOT NULL,
  request jsonb NOT NULL CHECK (jsonb_typeof(request) = 'object'),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  invalidated boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'unknown', 'stopped', 'completed')),
  reason text NOT NULL DEFAULT 'completion_unconfirmed' CHECK (reason <> ''),
  result jsonb CHECK (jsonb_typeof(result) = 'object'),
  result_digest text CHECK (result_digest ~ '^[0-9a-f]{64}$'),
  finished_at timestamptz,
  CHECK (CASE WHEN status = 'pending'
    THEN reason = 'completion_unconfirmed' AND num_nonnulls(result, result_digest, finished_at) = 0
    ELSE num_nonnulls(result, result_digest, finished_at) = 3 END)
);
CREATE UNIQUE INDEX preview_runs_open ON public.preview_runs ((1)) WHERE status IN ('pending', 'unknown');

GRANT SELECT (version, name, sha256) ON public.dl_migrations TO dl_preview;
GRANT SELECT (singleton, restore_id, hold) ON public.deployment TO dl_preview;
GRANT SELECT (run_id, request_id, permission_id, restore_id, launcher, request,
              invalidated, status, reason, result, result_digest),
  INSERT (run_id, request_id, permission_id, restore_id, launcher, request),
  UPDATE (invalidated, status, reason, result, result_digest, finished_at)
  ON public.preview_runs TO dl_preview;
