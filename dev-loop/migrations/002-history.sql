CREATE TABLE public.work_items (
  repo_id text NOT NULL,
  issue integer NOT NULL,
  work_id uuid NOT NULL,
  condition_version text NOT NULL,
  PRIMARY KEY (repo_id, issue, work_id),
  FOREIGN KEY (repo_id, issue) REFERENCES public.issues
);

CREATE TABLE public.work_runs (
  repo_id text NOT NULL,
  issue integer NOT NULL,
  work_id uuid NOT NULL,
  run_id uuid NOT NULL,
  role text NOT NULL CHECK (role = 'research'),
  PRIMARY KEY (repo_id, issue, work_id, run_id),
  UNIQUE (repo_id, run_id),
  FOREIGN KEY (repo_id, issue, work_id) REFERENCES public.work_items
);

-- The first successful attachment binds the work to one PR. Other PRs
-- reference only the attached runs. The issue keeps its original sequence.
CREATE TABLE public.work_receipts (
  repo_id text NOT NULL,
  issue integer NOT NULL,
  receipt_id uuid NOT NULL,
  event_seq integer NOT NULL CHECK (event_seq > 0),
  command_id uuid NOT NULL,
  actor text NOT NULL,
  restore_id text NOT NULL,
  input_hash text NOT NULL,
  operation text NOT NULL CHECK (operation IN ('link', 'start', 'result', 'attach')),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reason text,
  work_id uuid,
  run_id uuid,
  pr integer,
  owns_work boolean NOT NULL DEFAULT false,
  outcome text CHECK (outcome IN ('found', 'absent')),
  log_error text,
  PRIMARY KEY (repo_id, issue, receipt_id),
  UNIQUE (repo_id, issue, command_id),
  UNIQUE (repo_id, issue, event_seq),
  UNIQUE (repo_id, issue, run_id, operation, receipt_id),
  FOREIGN KEY (repo_id, issue) REFERENCES public.issues,
  FOREIGN KEY (repo_id, issue, work_id, run_id) REFERENCES public.work_runs,
  FOREIGN KEY (repo_id, issue, pr) REFERENCES public.issue_pr,
  CHECK ((work_id IS NOT NULL) = (run_id IS NOT NULL)),
  CHECK ((run_id IS NOT NULL) = (reason IS NULL AND operation <> 'link')),
  CHECK ((pr IS NOT NULL) = (reason IS NULL AND operation IN ('link', 'attach'))),
  CHECK (NOT owns_work OR (operation = 'attach' AND reason IS NULL)),
  CHECK ((outcome IS NOT NULL) = (reason IS NULL AND operation = 'result'))
);
CREATE UNIQUE INDEX work_run_event ON public.work_receipts (repo_id, run_id, operation)
  WHERE operation IN ('start', 'result');
CREATE UNIQUE INDEX work_attachment ON public.work_receipts (repo_id, issue, work_id)
  WHERE owns_work;
CREATE UNIQUE INDEX run_attachment ON public.work_receipts (repo_id, run_id, pr)
  WHERE operation = 'attach';

CREATE TABLE public.evidence_files (
  repo_id text NOT NULL,
  issue integer NOT NULL,
  run_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  operation text NOT NULL DEFAULT 'result' CHECK (operation = 'result'),
  file_id uuid NOT NULL,
  storage_key uuid NOT NULL UNIQUE,
  kind text NOT NULL,
  format text NOT NULL,
  stored_bytes integer NOT NULL CHECK (stored_bytes > 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  required boolean NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (clock_timestamp() + interval '1 day'),
  PRIMARY KEY (repo_id, file_id),
  UNIQUE (repo_id, run_id, kind),
  FOREIGN KEY (repo_id, issue, run_id, operation, receipt_id)
    REFERENCES public.work_receipts (repo_id, issue, run_id, operation, receipt_id),
  CHECK ((kind = 'log' AND format = 'jsonl.gz' AND NOT required) OR
         (kind = 'artifact' AND format = 'binary' AND required))
);

GRANT SELECT, INSERT ON public.work_items, public.work_runs,
  public.work_receipts, public.evidence_files TO dl_api;
