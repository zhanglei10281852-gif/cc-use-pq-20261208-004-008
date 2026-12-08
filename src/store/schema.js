export const SCHEMA = `
CREATE TABLE deployments(id INTEGER PRIMARY KEY CHECK (id = 1), spec TEXT NOT NULL) STRICT;
CREATE TABLE routes(
  id TEXT PRIMARY KEY, spec TEXT NOT NULL, state TEXT NOT NULL,
  stop INTEGER NOT NULL DEFAULT -1, at INTEGER NOT NULL, closed_at INTEGER
) STRICT;
CREATE TABLE trips(
  id TEXT PRIMARY KEY, route TEXT NOT NULL REFERENCES routes(id), tag TEXT NOT NULL,
  logger INTEGER NOT NULL, boot INTEGER NOT NULL, attached_at INTEGER NOT NULL,
  store TEXT NOT NULL, lot TEXT NOT NULL, product TEXT NOT NULL,
  weight INTEGER NOT NULL, space INTEGER NOT NULL, state TEXT NOT NULL,
  compartment TEXT, loaded_at INTEGER, load_order INTEGER, received_at INTEGER, done_at INTEGER
) STRICT;
CREATE UNIQUE INDEX active_tag ON trips(tag) WHERE done_at IS NULL;
CREATE UNIQUE INDEX active_logger ON trips(logger) WHERE done_at IS NULL;
CREATE UNIQUE INDEX boot_binding ON trips(logger, boot);
CREATE INDEX trips_by_route ON trips(route, state, compartment);
CREATE INDEX trips_by_lot ON trips(lot);
CREATE TABLE pages(
  trip TEXT NOT NULL REFERENCES trips(id), sequence INTEGER NOT NULL,
  hash TEXT NOT NULL, raw BLOB NOT NULL, received_at INTEGER NOT NULL,
  result TEXT NOT NULL, PRIMARY KEY(trip, sequence)
) STRICT;
CREATE TABLE readings(
  trip TEXT NOT NULL, tick INTEGER NOT NULL, sequence INTEGER NOT NULL,
  temperature INTEGER NOT NULL, flag INTEGER NOT NULL,
  PRIMARY KEY(trip, tick), FOREIGN KEY(trip, sequence) REFERENCES pages(trip, sequence)
) STRICT;
CREATE TABLE assessments(
  trip TEXT NOT NULL REFERENCES trips(id), revision INTEGER NOT NULL, at INTEGER NOT NULL,
  state TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(trip, revision)
) STRICT;
CREATE TABLE handovers(
  id TEXT PRIMARY KEY, route TEXT NOT NULL REFERENCES routes(id), stop INTEGER NOT NULL,
  at INTEGER NOT NULL, receipt TEXT NOT NULL
) STRICT;
CREATE TABLE scanner_batches(
  scanner TEXT NOT NULL, number INTEGER NOT NULL, fingerprint TEXT NOT NULL,
  at INTEGER NOT NULL, result TEXT NOT NULL, PRIMARY KEY(scanner,number)
) STRICT;
CREATE TABLE operations(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, reply TEXT NOT NULL
) STRICT;
CREATE TABLE journal(
  number INTEGER PRIMARY KEY, at INTEGER NOT NULL, route TEXT, trip TEXT,
  kind TEXT NOT NULL, payload TEXT NOT NULL
) STRICT;
CREATE INDEX journal_by_route ON journal(route, number);
`;

