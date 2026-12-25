-- The single deployment is private to the isolated stage 2 database.
CREATE TABLE deployment (
    singleton boolean PRIMARY KEY CHECK (singleton),
    restore_id text NOT NULL,
    hold boolean NOT NULL
);
INSERT INTO deployment VALUES (true, 'initial', false);

CREATE TABLE repositories (repo_id text PRIMARY KEY CHECK (repo_id ~ '^[1-9][0-9]{0,31}$'));
CREATE TABLE pulls (
    repo_id text REFERENCES repositories,
    pr integer CHECK (pr > 0),
    next_seq integer NOT NULL DEFAULT 1 CHECK (next_seq > 0),
    PRIMARY KEY (repo_id, pr)
);
CREATE TABLE issues (
    repo_id text REFERENCES repositories,
    issue integer CHECK (issue > 0),
    condition_version text NOT NULL,
    PRIMARY KEY (repo_id, issue)
);
CREATE TABLE issue_pr (
    repo_id text,
    issue integer,
    pr integer,
    role text NOT NULL CHECK (role IN ('requirement', 'reference')),
    source text NOT NULL,
    PRIMARY KEY (repo_id, issue, pr),
    FOREIGN KEY (repo_id, issue) REFERENCES issues,
    FOREIGN KEY (repo_id, pr) REFERENCES pulls
);
CREATE INDEX issue_pr_by_pull ON issue_pr (repo_id, pr);

-- Receipt data contains a small result projection, never the input or token.
CREATE TABLE receipts (
    repo_id text,
    pr integer,
    receipt_id text,
    command_id text NOT NULL,
    event_seq integer NOT NULL,
    actor text NOT NULL,
    operation text NOT NULL,
    fingerprint text NOT NULL,
    target_epoch integer NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    status integer NOT NULL CHECK (status IN (201,409,422)),
    details jsonb NOT NULL,
    PRIMARY KEY (repo_id, pr, receipt_id),
    UNIQUE (repo_id, pr, command_id),
    UNIQUE (repo_id, pr, event_seq),
    FOREIGN KEY (repo_id, pr) REFERENCES pulls
);
CREATE TABLE targets (
    repo_id text,
    pr integer,
    target_epoch integer CHECK (target_epoch > 0),
    snapshot jsonb NOT NULL,
    sync_receipt text NOT NULL,
    PRIMARY KEY (repo_id, pr, target_epoch),
    FOREIGN KEY (repo_id, pr, sync_receipt) REFERENCES receipts
);
CREATE TABLE requests (
    repo_id text,
    pr integer,
    request_id text,
    target_epoch integer NOT NULL,
    kind text NOT NULL CHECK (kind = 'test'),
    receipt_id text NOT NULL,
    PRIMARY KEY (repo_id, pr, request_id),
    FOREIGN KEY (repo_id, pr, target_epoch) REFERENCES targets,
    FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES receipts
);
CREATE TABLE items (
    repo_id text,
    pr integer,
    request_id text,
    item_id text,
    item_epoch integer CHECK (item_epoch > 0),
    required boolean NOT NULL,
    definition text NOT NULL,
    version text NOT NULL,
    conditions text NOT NULL,
    issue integer,
    condition_version text,
    PRIMARY KEY (repo_id, pr, request_id, item_id, item_epoch),
    FOREIGN KEY (repo_id, pr, request_id) REFERENCES requests,
    FOREIGN KEY (repo_id, issue, pr) REFERENCES issue_pr,
    CHECK ((issue IS NULL) = (condition_version IS NULL))
);

-- Start and finish are separately append-only. A later result cannot
-- substitute the then-current SHA/definition for those fixed at start.
CREATE TABLE measurements (
    repo_id text,
    pr integer,
    measurement_id text,
    start_receipt text NOT NULL,
    request_id text NOT NULL,
    item_id text NOT NULL,
    item_epoch integer NOT NULL,
    target_epoch integer NOT NULL,
    sha text NOT NULL,
    PRIMARY KEY (repo_id, pr, measurement_id),
    UNIQUE (repo_id, pr, start_receipt),
    FOREIGN KEY (repo_id, pr, start_receipt) REFERENCES receipts,
    FOREIGN KEY (repo_id, pr, target_epoch) REFERENCES targets,
    FOREIGN KEY (repo_id, pr, request_id, item_id, item_epoch) REFERENCES items
);
CREATE TABLE results (
    repo_id text,
    pr integer,
    measurement_id text,
    measurement_receipt text NOT NULL,
    result text NOT NULL CHECK (result IN ('pass', 'fail')),
    PRIMARY KEY (repo_id, pr, measurement_id),
    UNIQUE (repo_id, pr, measurement_receipt),
    FOREIGN KEY (repo_id, pr, measurement_id) REFERENCES measurements,
    FOREIGN KEY (repo_id, pr, measurement_receipt) REFERENCES receipts
);
CREATE TABLE answers (
    repo_id text,
    pr integer,
    request_id text,
    item_id text,
    item_epoch integer,
    receipt_id text NOT NULL,
    measurement_receipt text NOT NULL,
    decision_ref text NOT NULL,
    PRIMARY KEY (repo_id, pr, request_id, item_id, item_epoch),
    UNIQUE (repo_id, pr, decision_ref),
    FOREIGN KEY (repo_id, pr, request_id, item_id, item_epoch) REFERENCES items,
    FOREIGN KEY (repo_id, pr, receipt_id) REFERENCES receipts,
    FOREIGN KEY (repo_id, pr, measurement_receipt) REFERENCES results (repo_id, pr, measurement_receipt)
);

GRANT SELECT ON deployment TO dl_api;
GRANT SELECT, INSERT ON repositories, pulls, issues, issue_pr, receipts, targets,
    requests, items, measurements, results, answers TO dl_api;
GRANT UPDATE (next_seq) ON pulls TO dl_api;
GRANT UPDATE (condition_version) ON issues TO dl_api;
