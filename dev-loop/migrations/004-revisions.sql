-- A sync can accept several observed target transitions and/or individual
-- amendments. Keep the exact observation even when the target did not move.
CREATE TABLE public.sync_changes (
  repo_id text, pr integer, receipt_id text,
  basis_receipt text NOT NULL, change_ref text NOT NULL,
  snapshot jsonb NOT NULL, reason text NOT NULL, links jsonb NOT NULL,
  PRIMARY KEY (repo_id, pr, receipt_id),
  UNIQUE (repo_id, pr, basis_receipt),
  UNIQUE (repo_id, pr, change_ref),
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.receipts,
  FOREIGN KEY (repo_id, pr, basis_receipt) REFERENCES public.receipts,
  CHECK (receipt_id <> basis_receipt)
);

ALTER TABLE public.answers ADD COLUMN proposal_ref text,
  ADD CHECK (proposal_ref IS NULL OR answer = 'decline');

CREATE TABLE public.item_revisions (
  repo_id text, pr integer, request_id text, item_id text, item_epoch integer,
  prior_epoch integer NOT NULL, receipt_id text NOT NULL,
  proposal_ref text NOT NULL, decision_ref text NOT NULL, corrects_receipt text,
  expected_seq integer NOT NULL CHECK (expected_seq > 0),
  PRIMARY KEY (repo_id, pr, request_id, item_id, item_epoch),
  CHECK (item_epoch = prior_epoch + 1),
  UNIQUE (repo_id, pr, receipt_id, request_id, item_id),
  UNIQUE (repo_id, pr, decision_ref),
  FOREIGN KEY (repo_id, pr, request_id, item_id, prior_epoch) REFERENCES public.items,
  FOREIGN KEY (repo_id, pr, request_id, item_id, item_epoch) REFERENCES public.items,
  FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES public.sync_changes,
  FOREIGN KEY (repo_id, pr, corrects_receipt) REFERENCES public.answers,
  FOREIGN KEY (repo_id, pr, expected_seq) REFERENCES public.receipts (repo_id, pr, event_seq)
);

GRANT SELECT, INSERT ON public.sync_changes, public.item_revisions TO dl_api;
