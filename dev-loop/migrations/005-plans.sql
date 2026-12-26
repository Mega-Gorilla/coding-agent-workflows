-- A plan version and its reviews belong to one PR, independent of issue links.
-- Each receipt identifies one event. Its private proof stays out of the response.
CREATE TABLE public.plans (
  repo_id text, pr integer, receipt_id text,
  target_epoch integer NOT NULL,
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
  plan_version integer NOT NULL CHECK (plan_version > 0),
  previous_plan_id text,
  basis_receipt text NOT NULL,
  plan_ref text NOT NULL,
  PRIMARY KEY (repo_id, pr, receipt_id),
  UNIQUE (repo_id, pr, plan_version),
  UNIQUE NULLS NOT DISTINCT (repo_id, pr, previous_plan_id),
  CHECK ((plan_version = 1) = (previous_plan_id IS NULL)),
  CHECK (previous_plan_id <> receipt_id),
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, target_epoch) REFERENCES public.targets,
  FOREIGN KEY (repo_id, pr, previous_plan_id) REFERENCES public.plans,
  FOREIGN KEY (repo_id, pr, basis_receipt) REFERENCES public.receipts
);

CREATE TABLE public.plan_requests (
  repo_id text, pr integer, receipt_id text,
  target_epoch integer NOT NULL,
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
  plan_id text NOT NULL,
  assignment_ref text NOT NULL UNIQUE,
  PRIMARY KEY (repo_id, pr, receipt_id),
  UNIQUE (repo_id, pr, receipt_id, plan_id, target_epoch),
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, target_epoch) REFERENCES public.targets,
  FOREIGN KEY (repo_id, pr, plan_id) REFERENCES public.plans
);

-- A new request may review a previously approved plan on an updated target.
-- Bind the result to the target of that request, not the original registration.
CREATE TABLE public.plan_results (
  repo_id text, pr integer, receipt_id text,
  target_epoch integer NOT NULL,
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
  plan_id text NOT NULL,
  review_request_id text NOT NULL,
  execution_id text NOT NULL UNIQUE,
  result_ref text NOT NULL,
  verdict text NOT NULL CHECK (verdict IN ('approved', 'changes_requested', 'needs_user')),
  PRIMARY KEY (repo_id, pr, receipt_id),
  UNIQUE (repo_id, pr, review_request_id),
  UNIQUE (repo_id, pr, receipt_id, plan_id),
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, target_epoch) REFERENCES public.targets,
  FOREIGN KEY (repo_id, pr, plan_id) REFERENCES public.plans,
  FOREIGN KEY (repo_id, pr, review_request_id, plan_id, target_epoch)
    REFERENCES public.plan_requests (repo_id, pr, receipt_id, plan_id, target_epoch)
);

-- Evidence can change more than once without a new target or sync receipt.
CREATE TABLE public.plan_applications (
  repo_id text, pr integer, receipt_id text,
  target_epoch integer NOT NULL,
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
  plan_id text NOT NULL,
  approval_receipt text NOT NULL,
  from_receipt text NOT NULL,
  basis_receipt text NOT NULL,
  evidence_revision text NOT NULL,
  applicability_ref text NOT NULL,
  PRIMARY KEY (repo_id, pr, receipt_id),
  UNIQUE (repo_id, pr, from_receipt),
  UNIQUE (repo_id, pr, approval_receipt, target_epoch, evidence_revision),
  CHECK (from_receipt <> receipt_id),
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, target_epoch) REFERENCES public.targets,
  FOREIGN KEY (repo_id, pr, plan_id) REFERENCES public.plans,
  FOREIGN KEY (repo_id, pr, approval_receipt, plan_id)
    REFERENCES public.plan_results (repo_id, pr, receipt_id, plan_id),
  FOREIGN KEY (repo_id, pr, from_receipt) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, basis_receipt) REFERENCES public.receipts
);

GRANT SELECT, INSERT ON public.plans, public.plan_requests,
  public.plan_results, public.plan_applications TO dl_api;
