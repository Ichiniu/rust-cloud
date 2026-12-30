//! Public edits use one bearer link, never the browser's union of grants.
//! The grant stays Viewer so it cannot unlock account or DAV mutations.
use super::*;
use crate::application::{
    dtos::folder_dto::{CreateFolderDto, RenameFolderDto},
    ports::{
        file_ports::{FileManagementUseCase, FileUploadUseCase, StoredBlob},
        folder_ports::FolderUseCase,
        storage_ports::StorageUsagePort,
        trash_ports::TrashUseCase,
    },
    services::{
        file_upload_service::FileUploadService, storage_usage_service::StorageUsageService,
    },
};
use crate::common::di::ApplicationServices;
use crate::domain::services::path_service::validate_storage_name;

#[derive(serde::Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum Edit {
    RenameFile { id: Uuid, name: String },
    RenameFolder { id: Uuid, name: String },
    CreateFolder { id: Uuid, name: String },
    TrashFile { id: Uuid },
    TrashFolder { id: Uuid },
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Write {
    pub id: Uuid,
    // A new child under this folder OR an exact file version to replace.
    pub name: Option<String>,
    pub expected_hash: Option<String>,
}

impl Write {
    fn target(&self) -> Result<(Resource, Permission), DomainError> {
        match (&self.name, &self.expected_hash) {
            (Some(name), None) => {
                validate_storage_name(name).map_err(DomainError::validation_error)?;
                Ok((Resource::Folder(self.id), Permission::Create))
            }
            (None, Some(hash))
                if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) =>
            {
                Ok((Resource::File(self.id), Permission::Update))
            }
            _ => Err(DomainError::validation_error(
                "Provide a new filename or the file version to replace.",
            )),
        }
    }
}

fn denied(share: Uuid, target: Resource, reason: &'static str) -> DomainError {
    tracing::info!(target:"audit", event="share.edit_rejected",reason,share_id=%share,resource_id=%target.id(),"Public edit denied");
    DomainError::access_denied("Share", "Editing is not allowed here.")
}

impl ShareService {
    async fn editor_with_perms(
        &self,
        token: &str,
        unlock: Option<&str>,
        target: Resource,
        permission: Permission,
    ) -> Result<Uuid, DomainError> {
        let share = self.get_shared_link_with_unlock(token, unlock).await?;
        let parse = |s: &str| {
            Uuid::parse_str(s).map_err(|_| DomainError::validation_error("Invalid share"))
        };
        let id = parse(&share.id)?;
        let issuer = parse(&share.created_by)?;
        if !share.can_edit {
            return Err(denied(id, target, "viewer_only"));
        }
        let root = match share.item_type.as_str() {
            "file" => Resource::File(parse(&share.item_id)?),
            "folder" => Resource::Folder(parse(&share.item_id)?),
            _ => return Err(denied(id, target, "unsupported_target")),
        };
        if permission == Permission::Delete && root == target {
            return Err(denied(id, target, "shared_root"));
        }
        self.authorization
            .require(Subject::Token(id), Permission::Read, target)
            .await?;
        self.authorization
            .require(Subject::User(issuer), Permission::Share, root)
            .await?;
        self.authorization
            .require(Subject::User(issuer), permission, target)
            .await?;
        if self.link_access(id, target).await? != Some(true) {
            return Err(denied(id, target, "outside_link"));
        }
        Ok(issuer)
    }

    pub async fn edit_with_perms(
        &self,
        token: &str,
        unlock: Option<&str>,
        edit: Edit,
        apps: &ApplicationServices,
    ) -> Result<(), DomainError> {
        let (resource, permission) = match &edit {
            Edit::RenameFile { id, .. } => (Resource::File(*id), Permission::Update),
            Edit::RenameFolder { id, .. } => (Resource::Folder(*id), Permission::Update),
            Edit::CreateFolder { id, .. } => (Resource::Folder(*id), Permission::Create),
            Edit::TrashFile { id } => (Resource::File(*id), Permission::Delete),
            Edit::TrashFolder { id } => (Resource::Folder(*id), Permission::Delete),
        };
        let issuer = self
            .editor_with_perms(token, unlock, resource, permission)
            .await?;
        let id = resource.id().to_string();
        match edit {
            Edit::CreateFolder { name, .. } => {
                apps.folder_service
                    .create_folder_with_perms(
                        CreateFolderDto {
                            name,
                            parent_id: Some(id),
                        },
                        issuer,
                    )
                    .await?;
            }
            Edit::RenameFolder { name, .. } => {
                apps.folder_service
                    .rename_folder_with_perms(&id, RenameFolderDto { name }, issuer)
                    .await?;
            }
            Edit::RenameFile { name, .. } => {
                apps.file_management_service
                    .rename_file_with_perms(&id, issuer, &name)
                    .await?;
            }
            Edit::TrashFile { .. } | Edit::TrashFolder { .. } => {
                apps.trash_service
                    .as_ref()
                    .ok_or_else(|| DomainError::validation_error("Trash is disabled."))?
                    .move_to_trash(&id, resource.type_str(), issuer)
                    .await?;
            }
        }
        Ok(())
    }

    pub async fn check_write_with_perms(
        &self,
        token: &str,
        unlock: Option<&str>,
        write: &Write,
        size: u64,
        quota: &StorageUsageService,
    ) -> Result<Uuid, DomainError> {
        let (resource, permission) = write.target()?;
        let issuer = self
            .editor_with_perms(token, unlock, resource, permission)
            .await?;
        let (folder, growth) = if let Some(hash) = &write.expected_hash {
            let file = self.file_repository.get_file(&write.id.to_string()).await?;
            if file.content_hash() != hash {
                return Err(DomainError::precondition_failed(
                    "File",
                    "The file has changed. Refresh before replacing it.",
                ));
            }
            let parent = file
                .folder_id()
                .and_then(|id| Uuid::parse_str(id).ok())
                .ok_or_else(|| DomainError::validation_error("Missing parent folder"))?;
            (parent, size.saturating_sub(file.size()))
        } else {
            (write.id, size)
        };
        quota.check_storage_quota(issuer, growth).await?;
        quota.check_drive_quota_by_folder(folder, growth).await?;
        Ok(issuer)
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn write_with_perms(
        &self,
        token: &str,
        unlock: Option<&str>,
        write: Write,
        blob: StoredBlob,
        mime: String,
        uploads: &FileUploadService,
        quota: &StorageUsageService,
    ) -> Result<(), DomainError> {
        // A long upload is not a lease on the original permission.
        let issuer = match self
            .check_write_with_perms(token, unlock, &write, blob.size, quota)
            .await
        {
            Ok(id) => id,
            Err(e) => {
                uploads.discard_upload(&blob).await;
                return Err(e);
            }
        };
        let id = write.id.to_string();
        if let Some(name) = write.name {
            uploads
                .upload_file_streaming_with_perms(name, Some(id), mime, blob, issuer, None)
                .await?;
        } else {
            uploads
                .update_file_content_by_id_with_perms(
                    issuer,
                    &id,
                    blob,
                    None,
                    write.expected_hash.as_deref(),
                )
                .await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_write_cannot_redirect_or_blindly_overwrite() {
        let id = Uuid::new_v4();
        let mut write = Write {
            id,
            name: None,
            expected_hash: None,
        };
        assert!(write.target().is_err());
        write.name = Some("../outside.txt".into());
        assert!(write.target().is_err());
        write.name = Some("inside.txt".into());
        assert_eq!(
            write.target().unwrap(),
            (Resource::Folder(id), Permission::Create)
        );
        write.expected_hash = Some("a".repeat(64));
        assert!(write.target().is_err());
        write.name = None;
        assert_eq!(
            write.target().unwrap(),
            (Resource::File(id), Permission::Update)
        );
    }
}
