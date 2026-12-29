-- Logical truncation is atomic. Recycle encrypted sectors in small transactions,
-- so an unlink or replacement of a large pack never monopolizes the lease.
-- Keep the old read surface filtered, even for partial writes after regrowth.
BEGIN IMMEDIATE;
ALTER TABLE block RENAME TO sector;
CREATE TABLE discarded(
    inode INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE,
    first INTEGER NOT NULL CHECK(first>=0),
    stop INTEGER NOT NULL CHECK(stop>first),
    PRIMARY KEY(inode,first)
) STRICT, WITHOUT ROWID;
CREATE VIEW block AS
    SELECT b.inode,b.page,b.data FROM sector b
    WHERE b.page>=coalesce((SELECT stop FROM discarded d
           WHERE d.inode=b.inode AND d.first<=b.page ORDER BY d.first DESC LIMIT 1),0);
CREATE INDEX unlinked ON node(id) WHERE links=0;
PRAGMA user_version=1;
COMMIT;
