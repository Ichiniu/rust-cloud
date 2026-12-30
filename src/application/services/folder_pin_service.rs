//! A personal web PIN narrows an authenticated user's existing rights. DAV
//! sync and public share subjects keep their independent grants.
use crate::{
    application::ports::{
        auth_ports::PasswordHasherPort, authorization_ports::AuthorizationEngine,
    },
    common::errors::DomainError,
    domain::services::authorization::{Permission, Resource, Subject},
    infrastructure::services::{password_hasher::Argon2PasswordHasher, pg_acl_engine::PgAclEngine},
};
use std::{collections::HashSet, future::Future, sync::Arc};
use uuid::Uuid;

tokio::task_local! {
    static WEB_SESSION: Option<(Uuid, Option<Uuid>)>;
}

pub async fn web_session<F: Future>(user: Uuid, sid: Option<Uuid>, f: F) -> F::Output {
    WEB_SESSION.scope(Some((user, sid)), f).await
}

pub(crate) fn inherit_web_session_blocking<T>(work: impl FnOnce() -> T) -> impl FnOnce() -> T {
    let ctx = WEB_SESSION.try_with(|ctx| *ctx).unwrap_or(None);
    move || WEB_SESSION.sync_scope(ctx, work)
}

/// Capture the request context before moving work into a Tokio task.
pub(crate) fn inherit_web_session<F: Future>(future: F) -> impl Future<Output = F::Output> {
    WEB_SESSION.scope(WEB_SESSION.try_with(|ctx| *ctx).unwrap_or(None), future)
}

/// None skips the personal web restriction for non-web protocols. A web
/// credential without a session ID never matches a stored unlock.
pub(crate) fn web_pin_session(user: Uuid) -> Option<Uuid> {
    web_session_for(user).map(|sid| sid.unwrap_or_default())
}

fn web_session_for(user: Uuid) -> Option<Option<Uuid>> {
    WEB_SESSION
        .try_with(|ctx| ctx.filter(|(actor, _)| *actor == user).map(|(_, sid)| sid))
        .ok()
        .flatten()
}

fn denied(user: Uuid, id: Uuid, reason: &'static str, message: &'static str) -> DomainError {
    tracing::info!(target:"audit", event="folder_pin.denied", reason, caller_id=%user, target_id=%id, "Folder PIN request refused");
    DomainError::access_denied("FolderPin", message)
}

impl PgAclEngine {
    pub(crate) async fn require_web_pin(
        &self,
        subject: Subject,
        resource: Resource,
        tree: bool,
    ) -> Result<(), DomainError> {
        let Subject::User(user) = subject else {
            return Ok(());
        };
        let Some(sid) = web_session_for(user) else {
            return Ok(());
        };
        let (id, file) = match resource {
            Resource::File(id) => (id, true),
            Resource::Folder(id) => (id, false),
            _ => return Ok(()),
        };
        if let Some(folder) = self
            .blocked_by_pin(user, sid, id, file, tree && !file)
            .await?
        {
            let mut error = denied(
                user,
                folder,
                "pin_required",
                "Unlock the folder with its PIN first.",
            );
            error.entity_id = Some(folder.to_string());
            return Err(error);
        }
        Ok(())
    }

    pub(crate) async fn hidden_by_pin(
        &self,
        user: Uuid,
        ids: &[Uuid],
        files: bool,
    ) -> Result<HashSet<Uuid>, DomainError> {
        let Some(sid) = web_session_for(user) else {
            return Ok(HashSet::new());
        };
        self.blocked_parents(user, sid, ids, files).await
    }
}

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum PinAction {
    Status,
    Set { pin: String },
    Unlock { pin: String },
    Lock,
    Remove { pin: String },
}
#[derive(serde::Serialize)]
pub struct PinState {
    protected: bool,
    unlocked: bool,
}

pub struct FolderPinService {
    authz: Arc<PgAclEngine>,
    hasher: Arc<Argon2PasswordHasher>,
    hashes: tokio::sync::Semaphore,
}

fn valid_pin(pin: &str) -> bool {
    pin.len() == 6 && pin.bytes().all(|b| b.is_ascii_digit())
}

impl FolderPinService {
    pub fn new(authz: Arc<PgAclEngine>, hasher: Arc<Argon2PasswordHasher>) -> Self {
        Self {
            authz,
            hasher,
            hashes: tokio::sync::Semaphore::new(2),
        }
    }

    pub async fn manage_with_perms(
        &self,
        caller_id: Uuid,
        folder: Uuid,
        action: PinAction,
    ) -> Result<PinState, DomainError> {
        let sid = web_session_for(caller_id).flatten().ok_or_else(|| {
            denied(
                caller_id,
                folder,
                "web_session_required",
                "Sign in again to manage a folder PIN.",
            )
        })?;
        // Check the ordinary grant without requiring the PIN we are about to
        // verify. The exemption wraps only this single check, never data I/O.
        let grant = self.authz.require(
            Subject::User(caller_id),
            Permission::Read,
            Resource::Folder(folder),
        );
        if matches!(action, PinAction::Set { .. }) {
            grant.await?;
        } else {
            WEB_SESSION.scope(None, grant).await?;
        }
        // Bound aggregate Argon2 memory, including simultaneous attempts
        // against different folders by different users.
        let _slot =
            if matches!(action, PinAction::Status | PinAction::Lock) {
                None
            } else {
                Some(self.hashes.acquire().await.map_err(|_| {
                    DomainError::internal_error("FolderPin", "PIN service unavailable")
                })?)
            };
        let check = |pin: &str| {
            if valid_pin(pin) {
                Ok(())
            } else {
                Err(DomainError::validation_error("Use a six-digit PIN."))
            }
        };
        match action {
            PinAction::Status => {}
            PinAction::Set { pin } => {
                check(&pin)?;
                let hash = self.hasher.hash_password(&pin).await?;
                if !self.authz.insert_pin(caller_id, folder, &hash).await? {
                    return Err(DomainError::validation_error(
                        "This folder is already protected or is not a regular subfolder.",
                    ));
                }
            }
            PinAction::Lock => self.authz.relock_pin(caller_id, folder).await?,
            PinAction::Unlock { ref pin } | PinAction::Remove { ref pin } => {
                check(pin)?;
                let hash = self
                    .authz
                    .reserve_pin_attempt(caller_id, folder)
                    .await?
                    .ok_or_else(|| {
                        denied(
                            caller_id,
                            folder,
                            "cooldown_or_missing",
                            "PIN unavailable. Try again in five minutes.",
                        )
                    })?;
                if !self.hasher.verify_password(pin, &hash).await? {
                    return Err(denied(
                        caller_id,
                        folder,
                        "incorrect_pin",
                        "Incorrect PIN. After five failed attempts, wait five minutes.",
                    ));
                }
                if !self
                    .authz
                    .finish_pin_attempt(
                        caller_id,
                        folder,
                        sid,
                        &hash,
                        matches!(action, PinAction::Remove { .. }),
                    )
                    .await?
                {
                    return Err(denied(
                        caller_id,
                        folder,
                        "challenge_changed",
                        "The PIN or session changed. Please try again.",
                    ));
                }
            }
        }
        let status = self.authz.pin_status(caller_id, folder, sid).await?;
        Ok(PinState {
            protected: status.is_some(),
            unlocked: status == Some(true),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pin_is_six_ascii_digits_including_leading_zeroes() {
        assert!(valid_pin("001234"));
        for s in ["", "12345", "1234567", "12 345", "abcdef", "１２３４５６"] {
            assert!(!valid_pin(s));
        }
    }
    #[tokio::test]
    async fn pin_context_is_bound_to_one_principal_and_request() {
        let user = Uuid::new_v4();
        let sid = Uuid::new_v4();
        web_session(user, Some(sid), async {
            assert_eq!(web_session_for(user), Some(Some(sid)));
            assert_eq!(web_session_for(Uuid::new_v4()), None);
        })
        .await;
        assert_eq!(web_session_for(user), None);
    }
}
