-- One chain of successful registrations per PR. A new target or a stale
-- report does not start a second chain.
CREATE TABLE public.reports (
  repo_id text, pr integer, report_id text,
  previous_id text,
  target_epoch integer NOT NULL,
  code_review_id text NOT NULL,
  consistency_review_id text NOT NULL,
  proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
  code_kind text GENERATED ALWAYS AS ('code'::text) STORED NOT NULL,
  consistency_kind text GENERATED ALWAYS AS ('consistency'::text) STORED NOT NULL,
  result_mode text GENERATED ALWAYS AS ('result'::text) STORED NOT NULL,
  PRIMARY KEY (repo_id, pr, report_id),
  UNIQUE NULLS NOT DISTINCT (repo_id, pr, previous_id),
  CHECK (previous_id <> report_id),
  FOREIGN KEY (repo_id, pr, report_id) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, previous_id) REFERENCES public.reports,
  FOREIGN KEY (repo_id, pr, target_epoch) REFERENCES public.targets,
  FOREIGN KEY (repo_id, pr, code_review_id, code_kind)
    REFERENCES public.reviews (repo_id, pr, review_id, kind),
  FOREIGN KEY (repo_id, pr, consistency_review_id, consistency_kind)
    REFERENCES public.reviews (repo_id, pr, review_id, kind),
  FOREIGN KEY (repo_id, pr, code_review_id, result_mode)
    REFERENCES public.review_terminals (repo_id, pr, review_id, mode),
  FOREIGN KEY (repo_id, pr, consistency_review_id, result_mode)
    REFERENCES public.review_terminals (repo_id, pr, review_id, mode)
);

-- The same receipt may support several parts of the report.
CREATE TABLE public.report_inputs (
  repo_id text, pr integer, report_id text, receipt_id text, role text,
  PRIMARY KEY (repo_id, pr, report_id, receipt_id, role),
  FOREIGN KEY (repo_id, pr, report_id) REFERENCES public.reports,
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.receipts
);

GRANT SELECT, INSERT ON public.reports, public.report_inputs TO dl_api;
