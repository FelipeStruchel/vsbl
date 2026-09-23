-- signaling/migrations/002_room_owner_and_display_name.sql
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS owner_session_id UUID REFERENCES sessions(id);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS display_name TEXT;
DROP TABLE IF EXISTS room_presenters;
