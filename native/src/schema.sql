PRAGMA journal_mode=WAL;
PRAGMA temp_store=FILE;
PRAGMA temp.cache_size=-512;
CREATE TABLE IF NOT EXISTS downloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL,
    source TEXT NOT NULL,
    source_id TEXT NOT NULL,
    title TEXT NOT NULL,
    artists TEXT NOT NULL,
    album TEXT,
    quality TEXT,
    ext TEXT,
    path TEXT NOT NULL UNIQUE,
    size INTEGER DEFAULT 0,
    duration INTEGER DEFAULT 0,
    cover_url TEXT,
    provider TEXT,
    lyrics INTEGER DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_downloads_created ON downloads(created_at DESC);
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TEMP TABLE tracks(uid TEXT PRIMARY KEY,data TEXT,extra TEXT,expires INTEGER);
CREATE INDEX temp.track_expiry ON tracks(expires);
CREATE TEMP TABLE lines(uid TEXT PRIMARY KEY,data TEXT,expires INTEGER);
CREATE TABLE IF NOT EXISTS local_roots (
    path TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    added_at TEXT NOT NULL,
    scanned_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS local_tracks (
    id TEXT PRIMARY KEY,
    root TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    name TEXT NOT NULL,
    ext TEXT NOT NULL DEFAULT '',
    size INTEGER DEFAULT 0,
    mtime INTEGER DEFAULT 0,
    title TEXT NOT NULL DEFAULT '',
    artist TEXT NOT NULL DEFAULT '',
    artists TEXT NOT NULL DEFAULT '[]',
    album TEXT NOT NULL DEFAULT '',
    duration INTEGER DEFAULT 0,
    lrc TEXT NOT NULL DEFAULT '',
    lrc_translated TEXT NOT NULL DEFAULT '',
    lyric_source TEXT NOT NULL DEFAULT '',
    quality TEXT NOT NULL DEFAULT '',
    has_cover INTEGER DEFAULT 0,
    tag_state TEXT NOT NULL DEFAULT '',
    added_at TEXT NOT NULL,
    UNIQUE(root, rel_path)
);
CREATE INDEX IF NOT EXISTS idx_local_tracks_root ON local_tracks(root);
CREATE TABLE IF NOT EXISTS local_covers (
    id TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    data BLOB NOT NULL
);
