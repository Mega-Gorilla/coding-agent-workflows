-- The start receipt identifies the review. Keep one chain per kind, even
-- across new targets, plan changes and interrupted rounds.
CREATE TABLE public.reviews (
  repo_id text, pr integer, review_id text,
  kind text NOT NULL CHECK (kind IN ('code', 'consistency')),
  previous_id text,
  target_epoch integer NOT NULL,
  plan_id text NOT NULL,
  approval_receipt text NOT NULL,
  applied_receipt text,
  code_review_id text,
  assignment_ref text NOT NULL UNIQUE,
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
  code_kind text GENERATED ALWAYS AS ('code'::text) STORED,
  PRIMARY KEY (repo_id, pr, review_id),
  UNIQUE NULLS NOT DISTINCT (repo_id, pr, kind, previous_id),
  UNIQUE (repo_id, pr, review_id, kind),
  CHECK (previous_id <> review_id),
  CHECK ((kind = 'consistency') = (code_review_id IS NOT NULL)),
  FOREIGN KEY (repo_id, pr, review_id) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, previous_id, kind) REFERENCES public.reviews (repo_id, pr, review_id, kind),
  FOREIGN KEY (repo_id, pr, code_review_id, code_kind) REFERENCES public.reviews (repo_id, pr, review_id, kind),
  FOREIGN KEY (repo_id, pr, target_epoch) REFERENCES public.targets,
  -- The original approval may predate the target to which it now applies.
  FOREIGN KEY (repo_id, pr, approval_receipt, plan_id)
    REFERENCES public.plan_results (repo_id, pr, receipt_id, plan_id),
  FOREIGN KEY (repo_id, pr, applied_receipt) REFERENCES public.plan_applications
);

-- The private start proof freezes the versions and external evidence.
-- A single receipt can contribute to more than one role.
CREATE TABLE public.review_inputs (
  repo_id text, pr integer, review_id text, receipt_id text, role text,
  PRIMARY KEY (repo_id, pr, review_id, receipt_id, role),
  FOREIGN KEY (repo_id, pr, review_id) REFERENCES public.reviews,
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.receipts
);

CREATE TABLE public.review_launches (
  repo_id text, pr integer, review_id text,
  receipt_id text NOT NULL,
  attempt_id text NOT NULL UNIQUE,
  execution_id text NOT NULL UNIQUE,
  launch_ref text NOT NULL,
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
  PRIMARY KEY (repo_id, pr, review_id),
  UNIQUE (repo_id, pr, receipt_id),
  UNIQUE (repo_id, pr, review_id, attempt_id),
  FOREIGN KEY (repo_id, pr, review_id) REFERENCES public.reviews,
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.receipts
);

-- Results and interruptions compete for the same key. Only cancellation
-- before launch has no attempt and no external completion record.
CREATE TABLE public.review_terminals (
  repo_id text, pr integer, review_id text,
  receipt_id text NOT NULL,
  attempt_id text,
  mode text NOT NULL CHECK (mode IN ('result', 'cancel', 'ended')),
  verdict text CHECK (verdict IN ('approved', 'changes_requested')),
  source_ref text,
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
  PRIMARY KEY (repo_id, pr, review_id),
  UNIQUE (repo_id, pr, receipt_id),
  UNIQUE (repo_id, pr, review_id, mode),
  CHECK ((mode = 'cancel') = (attempt_id IS NULL)),
  CHECK ((mode = 'cancel') = (source_ref IS NULL)),
  CHECK ((mode = 'result') = (verdict IS NOT NULL)),
  FOREIGN KEY (repo_id, pr, review_id) REFERENCES public.reviews,
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, review_id, attempt_id)
    REFERENCES public.review_launches (repo_id, pr, review_id, attempt_id)
);

-- Only a result can record findings. Carried findings must point back to
-- the original result's copy of the same finding, even after interruptions.
CREATE TABLE public.review_findings (
  repo_id text, pr integer, review_id text, origin_id text, finding_id text,
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
  result_mode text GENERATED ALWAYS AS ('result'::text) STORED,
  inherited_from text GENERATED ALWAYS AS (NULLIF(origin_id, review_id)) STORED,
  PRIMARY KEY (repo_id, pr, review_id, origin_id, finding_id),
  FOREIGN KEY (repo_id, pr, review_id, result_mode)
    REFERENCES public.review_terminals (repo_id, pr, review_id, mode),
  FOREIGN KEY (repo_id, pr, inherited_from, origin_id, finding_id) REFERENCES public.review_findings
);

GRANT SELECT, INSERT ON public.reviews, public.review_inputs, public.review_launches,
  public.review_terminals, public.review_findings TO dl_api;
