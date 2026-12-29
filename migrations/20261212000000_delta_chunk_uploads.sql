-- A server-hashed PUT proves possession even when the same bytes already
-- belong to a different drive. Receipts expire independently of file grants.
CREATE TABLE storage.delta_chunk_uploads (
    hash VARCHAR(64) NOT NULL REFERENCES storage.blobs(hash) ON DELETE CASCADE,
    caller_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (hash, caller_id)
);

CREATE INDEX delta_chunk_uploads_expiry ON storage.delta_chunk_uploads (expires_at);
CREATE INDEX delta_chunk_uploads_caller ON storage.delta_chunk_uploads (caller_id);
