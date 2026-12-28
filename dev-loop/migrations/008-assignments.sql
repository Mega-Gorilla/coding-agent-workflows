-- A migrated PR starts unassigned. A generation is issued only on an explicit claim.
ALTER TABLE public.pulls ADD COLUMN generation bigint NOT NULL DEFAULT 0
  CHECK (generation BETWEEN 0 AND 9007199254740991);

CREATE TABLE public.assignments (
  repo_id text, pr integer, generation bigint CHECK (generation BETWEEN 1 AND 9007199254740991),
  head_repo_id text NOT NULL CHECK (head_repo_id ~ '^[1-9][0-9]{0,31}$'),
  head_ref text COLLATE "C" NOT NULL CHECK (head_ref ~ '^refs/heads/[^[:space:]/]+(/[^[:space:]/]+)*$'),
  actor text NOT NULL, agent text NOT NULL, device text NOT NULL, session text NOT NULL,
  restore_id text NOT NULL, target_epoch integer NOT NULL, claim_receipt text NOT NULL,
  last_heartbeat_at timestamptz NOT NULL, lease_expires_at timestamptz NOT NULL,
  released_at timestamptz, release_reason text, release_receipt text,
  PRIMARY KEY (repo_id, pr, generation),
  FOREIGN KEY (repo_id, pr, target_epoch) REFERENCES public.targets,
  FOREIGN KEY (repo_id, pr, claim_receipt) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, release_receipt) REFERENCES public.receipts,
  CHECK (lease_expires_at = last_heartbeat_at + interval '300 seconds'),
  CHECK (num_nonnulls(released_at, release_reason, release_receipt) IN (0, 3)),
  CHECK ((release_reason = 'expired' AND released_at = lease_expires_at) OR
         (release_reason = 'manual' AND released_at >= last_heartbeat_at AND released_at < lease_expires_at))
);
CREATE UNIQUE INDEX assignments_open_pr ON public.assignments (repo_id, pr) WHERE released_at IS NULL;
CREATE UNIQUE INDEX assignments_open_head ON public.assignments (head_repo_id, head_ref) WHERE released_at IS NULL;

-- The operation supplies the DB clock after locking. The boundary tests use
-- fixed instants with the same comparison, including PostgreSQL microseconds.
CREATE FUNCTION public.assignment_state(last_heartbeat_at timestamptz, lease_expires_at timestamptz, observed_at timestamptz)
RETURNS text LANGUAGE sql IMMUTABLE STRICT
RETURN CASE WHEN observed_at >= lease_expires_at THEN 'expired'
            WHEN observed_at >= last_heartbeat_at + interval '90 seconds' THEN 'unknown'
            ELSE 'active' END;

REVOKE ALL ON FUNCTION public.assignment_state(timestamptz, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.assignment_state(timestamptz, timestamptz, timestamptz) TO dl_api;
GRANT UPDATE (generation) ON public.pulls TO dl_api;
GRANT SELECT, INSERT, UPDATE (last_heartbeat_at, lease_expires_at, released_at, release_reason, release_receipt)
  ON public.assignments TO dl_api;
