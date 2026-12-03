-- Decks can be kept inside the database (used on Vercel, which has no disk).
ALTER TABLE files ADD COLUMN IF NOT EXISTS data bytea;
ALTER TABLE files ALTER COLUMN path DROP NOT NULL;
