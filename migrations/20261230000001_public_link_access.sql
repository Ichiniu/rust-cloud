-- Existing links deliberately become preview-only. Anonymous grants remain
-- read-only. An editor operation must also verify the live link and its scope.
ALTER TABLE storage.shares ADD COLUMN can_edit boolean NOT NULL DEFAULT false;
