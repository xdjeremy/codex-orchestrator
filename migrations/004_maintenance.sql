CREATE TABLE rakazo_maintenance (
  singleton boolean PRIMARY KEY CHECK (singleton),
  enabled boolean NOT NULL
);

INSERT INTO rakazo_maintenance (singleton, enabled) VALUES (true, false);
