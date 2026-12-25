ALTER TABLE public.requests DROP CONSTRAINT requests_kind_check;
ALTER TABLE public.requests ADD CHECK (kind IN ('test', 'operation', 'decision'));

-- A correction closes its predecessor at the successor's registration.
-- Withdrawals have no successor and may occur independently in the same PR.
CREATE TABLE public.request_closures (
  repo_id text,
  pr integer,
  request_id text,
  successor_id text,
  receipt_id text NOT NULL,
  decision_ref text NOT NULL,
  expected_seq integer NOT NULL CHECK (expected_seq > 0),
  PRIMARY KEY (repo_id, pr, request_id),
  UNIQUE (repo_id, pr, successor_id),
  UNIQUE (repo_id, pr, receipt_id),
  UNIQUE (repo_id, pr, decision_ref),
  FOREIGN KEY (repo_id, pr, request_id) REFERENCES public.requests,
  FOREIGN KEY (repo_id, pr, successor_id) REFERENCES public.requests,
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, expected_seq) REFERENCES public.receipts (repo_id, pr, event_seq),
  CHECK (successor_id <> request_id)
);
GRANT SELECT, INSERT ON public.request_closures TO dl_api;

-- Only 2A rows implicitly accept a measurement. Preserve their receipts,
-- source references and item identity while allowing append-only corrections.
ALTER TABLE public.answers
  DROP CONSTRAINT answers_pkey,
  ALTER COLUMN request_id SET NOT NULL,
  ALTER COLUMN item_id SET NOT NULL,
  ALTER COLUMN item_epoch SET NOT NULL,
  ALTER COLUMN measurement_receipt DROP NOT NULL,
  ADD COLUMN answer text NOT NULL DEFAULT 'accept_measurement',
  ADD COLUMN reason_code text,
  ADD COLUMN corrects_receipt text,
  ADD PRIMARY KEY (repo_id, pr, receipt_id),
  ADD UNIQUE NULLS NOT DISTINCT (repo_id, pr, request_id, item_id, item_epoch, corrects_receipt),
  ADD CHECK (answer IN ('accept_measurement', 'complete_operation', 'acknowledge', 'decline')),
  ADD CHECK ((answer = 'accept_measurement') = (measurement_receipt IS NOT NULL)),
  ADD CHECK ((answer = 'decline') = (reason_code IS NOT NULL)),
  ADD CHECK (reason_code = 'user_declined'),
  ADD CHECK (corrects_receipt <> receipt_id);
ALTER TABLE public.answers
  ALTER COLUMN answer DROP DEFAULT,
  ADD FOREIGN KEY (repo_id, pr, corrects_receipt) REFERENCES public.answers;
