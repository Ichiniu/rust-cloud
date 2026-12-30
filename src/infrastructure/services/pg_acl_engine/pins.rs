//! Personal PIN queries share the ACL pool. ltree predicates use the live
//! parent, not paths captured when the PIN was set.
use super::PgAclEngine;
use crate::common::errors::DomainError;
use std::collections::HashSet;
use uuid::Uuid;

fn db_error(err: sqlx::Error) -> DomainError {
    tracing::error!(error = %err, "Folder PIN storage failed");
    DomainError::internal_error("FolderPinStorage", "Could not access folder protection")
}

impl PgAclEngine {
    pub(crate) async fn blocked_by_pin(
        &self,
        user: Uuid,
        session: Option<Uuid>,
        id: Uuid,
        file: bool,
        subtree: bool,
    ) -> Result<Option<Uuid>, DomainError> {
        sqlx::query_scalar::<_, Uuid>(
            "SELECT pin.id FROM auth.locked_folders($1,$2) pin
             JOIN storage.folders target ON target.drive_id=pin.drive_id
             WHERE target.id = CASE WHEN $4 THEN (SELECT folder_id FROM storage.files WHERE id=$3) ELSE $3 END
               AND (target.lpath <@ pin.lpath OR ($5 AND pin.lpath <@ target.lpath))
             ORDER BY nlevel(pin.lpath) LIMIT 1")
            .bind(user).bind(session).bind(id).bind(file).bind(subtree)
            .fetch_optional(self.pool.as_ref()).await.map_err(db_error)
    }

    pub(crate) async fn blocked_parents(
        &self,
        user: Uuid,
        session: Option<Uuid>,
        ids: &[Uuid],
        files: bool,
    ) -> Result<HashSet<Uuid>, DomainError> {
        if ids.is_empty() {
            return Ok(HashSet::new());
        }
        let query = if files {
            "SELECT f.id FROM storage.files f JOIN storage.folders p ON p.id=f.folder_id
             WHERE f.id=ANY($3) AND EXISTS (SELECT 1 FROM auth.locked_folders($1,$2) l
             WHERE p.drive_id=l.drive_id AND p.lpath <@ l.lpath)"
        } else {
            "SELECT p.id FROM storage.folders p
             WHERE p.id=ANY($3) AND EXISTS (SELECT 1 FROM auth.locked_folders($1,$2) l
             WHERE p.drive_id=l.drive_id AND p.lpath <@ l.lpath)"
        };
        let blocked: Vec<Uuid> = sqlx::query_scalar(query)
            .bind(user)
            .bind(session)
            .bind(ids)
            .fetch_all(self.pool.as_ref())
            .await
            .map_err(db_error)?;
        Ok(blocked.into_iter().collect())
    }

    pub(crate) async fn pin_status(
        &self,
        user: Uuid,
        folder: Uuid,
        session: Uuid,
    ) -> Result<Option<bool>, DomainError> {
        sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM auth.folder_pin_unlocks
            WHERE user_id=$1 AND folder_id=$2 AND session_id=$3 AND expires_at>now())
            FROM auth.folder_pins WHERE user_id=$1 AND folder_id=$2",
        )
        .bind(user)
        .bind(folder)
        .bind(session)
        .fetch_optional(self.pool.as_ref())
        .await
        .map_err(db_error)
    }

    pub(crate) async fn insert_pin(
        &self,
        user: Uuid,
        folder: Uuid,
        hash: &str,
    ) -> Result<bool, DomainError> {
        let result = sqlx::query("INSERT INTO auth.folder_pins(user_id, folder_id, pin_hash)
             SELECT $1,id,$3 FROM storage.folders WHERE id=$2 AND parent_id IS NOT NULL AND NOT is_trashed
             ON CONFLICT DO NOTHING")
             .bind(user).bind(folder).bind(hash).execute(self.pool.as_ref()).await.map_err(db_error)?;
        Ok(result.rows_affected() == 1)
    }

    // Reserve a try *before* Argon2. Parallel attempts from other sessions
    // cannot evade the cooldown or hold a DB connection while hashing.
    pub(crate) async fn reserve_pin_attempt(
        &self,
        user: Uuid,
        folder: Uuid,
    ) -> Result<Option<String>, DomainError> {
        sqlx::query_scalar(
            "UPDATE auth.folder_pins SET
             failures = CASE WHEN failures>=5 THEN 1 ELSE failures+1 END,
             retry_after = CASE WHEN failures=4 THEN now()+interval '5 minutes' ELSE NULL END
             WHERE user_id=$1 AND folder_id=$2 AND (retry_after IS NULL OR retry_after<=now())
             RETURNING pin_hash",
        )
        .bind(user)
        .bind(folder)
        .fetch_optional(self.pool.as_ref())
        .await
        .map_err(db_error)
    }

    pub(crate) async fn finish_pin_attempt(
        &self,
        user: Uuid,
        folder: Uuid,
        session: Uuid,
        hash: &str,
        remove: bool,
    ) -> Result<bool, DomainError> {
        if remove {
            let deleted = sqlx::query(
                "DELETE FROM auth.folder_pins WHERE user_id=$1 AND folder_id=$2 AND pin_hash=$3",
            )
            .bind(user)
            .bind(folder)
            .bind(hash)
            .execute(self.pool.as_ref())
            .await
            .map_err(db_error)?;
            return Ok(deleted.rows_affected() == 1);
        }
        // The verified version must still exist. Replacing the PIN invalidates
        // both outstanding challenges and previously issued session unlocks.
        let updated = sqlx::query("WITH verified AS (
            UPDATE auth.folder_pins SET failures=0, retry_after=NULL
             WHERE user_id=$1 AND folder_id=$2 AND pin_hash=$3 RETURNING user_id,folder_id)
            INSERT INTO auth.folder_pin_unlocks (user_id,folder_id,session_id,expires_at)
            SELECT v.user_id,v.folder_id,s.id,now()+interval '15 minutes'
            FROM verified v JOIN auth.sessions s ON s.id=$4 AND s.user_id=v.user_id AND NOT s.revoked
            ON CONFLICT (user_id,folder_id,session_id) DO UPDATE SET expires_at=EXCLUDED.expires_at")
            .bind(user).bind(folder).bind(hash).bind(session)
            .execute(self.pool.as_ref()).await.map_err(db_error)?;
        Ok(updated.rows_affected() == 1)
    }

    pub(crate) async fn relock_pin(&self, user: Uuid, folder: Uuid) -> Result<(), DomainError> {
        sqlx::query("DELETE FROM auth.folder_pin_unlocks WHERE user_id=$1 AND folder_id=$2")
            .bind(user)
            .bind(folder)
            .execute(self.pool.as_ref())
            .await
            .map_err(db_error)?;
        Ok(())
    }
}
