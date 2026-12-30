-- PINs are personal web restrictions. They never replace storage grants.
CREATE TABLE auth.folder_pins (
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    folder_id uuid NOT NULL REFERENCES storage.folders(id) ON DELETE CASCADE,
    pin_hash text NOT NULL,
    failures integer NOT NULL DEFAULT 0,
    retry_after timestamptz,
    PRIMARY KEY (user_id, folder_id)
);
CREATE INDEX folder_pins_folder_idx ON auth.folder_pins (folder_id);

CREATE TABLE auth.folder_pin_unlocks (
    user_id uuid NOT NULL,
    folder_id uuid NOT NULL,
    session_id uuid NOT NULL REFERENCES auth.sessions(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (user_id, folder_id, session_id),
    FOREIGN KEY (user_id, folder_id) REFERENCES auth.folder_pins(user_id, folder_id) ON DELETE CASCADE
);
CREATE INDEX folder_pin_unlocks_session_idx ON auth.folder_pin_unlocks (session_id);

-- Resolve live paths so folder moves and renames do not invalidate the lock.
CREATE FUNCTION auth.locked_folders(p_user uuid, p_session uuid)
RETURNS TABLE (id uuid, drive_id uuid, lpath ltree)
LANGUAGE sql STABLE AS $$
    SELECT f.id, f.drive_id, f.lpath
    FROM auth.folder_pins p
    JOIN storage.folders f ON f.id = p.folder_id
    WHERE p.user_id = p_user AND NOT EXISTS (
        SELECT 1 FROM auth.folder_pin_unlocks u
        WHERE u.user_id = p_user AND u.folder_id = p.folder_id
          AND u.session_id = p_session AND u.expires_at > now()
    )
$$;

-- A blob/chunk is still available if the caller has an independent,
-- unlocked file referencing it. Non-web requests have no PIN context.
CREATE FUNCTION auth.pin_visible(p_user uuid,p_session uuid,p_parent uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT p_session IS NULL OR NOT EXISTS (
        SELECT 1 FROM auth.locked_folders(p_user,p_session) pin
        JOIN storage.folders parent ON parent.id=p_parent
          AND parent.drive_id=pin.drive_id AND parent.lpath <@ pin.lpath
    )
$$;
