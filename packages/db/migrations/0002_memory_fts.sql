-- Full-text index over the assistant's memory files (/data/memory/*.md). The files are the
-- source of truth; this table is rebuilt from them on startup and updated on every write.
CREATE VIRTUAL TABLE `memory_fts` USING fts5(`path` UNINDEXED, `content`, tokenize = 'porter unicode61');
