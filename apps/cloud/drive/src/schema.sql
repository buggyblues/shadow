-- Plaintext names, symlink targets and blocks all stay inside SQLCipher.
CREATE TABLE state(
  id INTEGER PRIMARY KEY CHECK(id=1), tag TEXT NOT NULL,
  capacity INTEGER NOT NULL, files INTEGER NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0 CHECK(used BETWEEN 0 AND capacity),
  entries INTEGER NOT NULL DEFAULT 0 CHECK(entries BETWEEN 0 AND files)
) STRICT;
CREATE TABLE node(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind INTEGER NOT NULL CHECK(kind IN (1,2,3)),
  mode INTEGER NOT NULL, length INTEGER NOT NULL DEFAULT 0,
  atime INTEGER NOT NULL, mtime INTEGER NOT NULL, ctime INTEGER NOT NULL,
  subdirs INTEGER NOT NULL DEFAULT 0, links INTEGER NOT NULL DEFAULT 0 CHECK(links>=0), target BLOB
) STRICT;
CREATE TABLE entry(
  cookie INTEGER PRIMARY KEY AUTOINCREMENT,
  parent INTEGER NOT NULL REFERENCES node(id), name BLOB NOT NULL,
  child INTEGER NOT NULL REFERENCES node(id), UNIQUE(parent,name)
) STRICT;
CREATE INDEX by_parent ON entry(parent,cookie);
CREATE INDEX by_child ON entry(child);
CREATE TABLE block(
  inode INTEGER NOT NULL REFERENCES node(id) ON DELETE CASCADE, page INTEGER NOT NULL,
  data BLOB NOT NULL, PRIMARY KEY(inode,page)
) STRICT, WITHOUT ROWID;

-- Count the first directory entry at inode allocation. An unlinked but open
-- file remains charged. Additional hard links each cost an entry, never data.
CREATE TRIGGER alloc AFTER INSERT ON node BEGIN
  UPDATE state SET entries=entries+1,used=used+NEW.length;
END;
CREATE TRIGGER grow AFTER UPDATE OF length ON node BEGIN
  UPDATE state SET used=used+NEW.length-OLD.length;
END;
CREATE TRIGGER free AFTER DELETE ON node BEGIN
  UPDATE state SET entries=entries-1,used=used-OLD.length;
END;
CREATE TRIGGER linked AFTER INSERT ON entry BEGIN
  UPDATE state SET entries=entries+1 WHERE (SELECT links FROM node WHERE id=NEW.child)>0;
  UPDATE node SET subdirs=subdirs+1 WHERE id=NEW.parent AND (SELECT kind FROM node WHERE id=NEW.child)=2;
  UPDATE node SET links=links+1 WHERE id=NEW.child;
END;
CREATE TRIGGER unlinked AFTER DELETE ON entry BEGIN
  UPDATE state SET entries=entries-1 WHERE (SELECT links FROM node WHERE id=OLD.child)>1;
  UPDATE node SET subdirs=subdirs-1 WHERE id=OLD.parent AND (SELECT kind FROM node WHERE id=OLD.child)=2;
  UPDATE node SET links=links-1 WHERE id=OLD.child;
END;
CREATE TRIGGER moved AFTER UPDATE OF parent ON entry WHEN OLD.parent<>NEW.parent AND (SELECT kind FROM node WHERE id=NEW.child)=2 BEGIN
  UPDATE node SET subdirs=subdirs-1 WHERE id=OLD.parent;
  UPDATE node SET subdirs=subdirs+1 WHERE id=NEW.parent;
END;
