//! Extract an immutable source version into a new sibling folder. All writes
//! go through the ordinary folder and file services, never a filesystem path.
use std::collections::HashMap;
use std::io;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use futures::TryStreamExt;
use moka::sync::Cache;
use tokio::sync::Semaphore;
use uuid::Uuid;
use zip::ZipArchive;

use crate::application::dtos::folder_dto::CreateFolderDto;
use crate::application::ports::authorization_ports::AuthorizationEngine;
use crate::application::ports::file_ports::{FileUploadUseCase, StoredBlob};
use crate::application::ports::folder_ports::FolderUseCase;
use crate::application::ports::storage_ports::FileReadPort;
use crate::application::services::{
    file_upload_service::FileUploadService, folder_service::FolderService,
    storage_usage_service::StorageUsageService,
};
use crate::common::errors::{DomainError, ErrorKind, Result};
use crate::common::mime_detect::{MAGIC_BYTES_LEN, refine_content_type};
use crate::domain::services::authorization::{Permission, Resource, Subject};
use crate::infrastructure::repositories::pg::FileBlobReadRepository;
use crate::infrastructure::services::{
    blob_handler::BlobHandler, pg_acl_engine::PgAclEngine, zip_reader,
};

#[derive(Clone)]
enum State {
    Running,
    Done(String),
    Failed(ErrorKind, String),
}

#[derive(Clone)]
struct Job {
    caller: Uuid,
    file: Uuid,
    state: State,
}

pub struct ZipExtractionService {
    blobs: Arc<BlobHandler>,
    files: Arc<FileBlobReadRepository>,
    folders: Arc<FolderService>,
    uploads: Arc<FileUploadService>,
    quota: Arc<StorageUsageService>,
    authz: Arc<PgAclEngine>,
    limit: u64,
    workers: Arc<Semaphore>,
    jobs: Cache<Uuid, Job>,
}

impl ZipExtractionService {
    pub fn new(
        blobs: Arc<BlobHandler>,
        files: Arc<FileBlobReadRepository>,
        folders: Arc<FolderService>,
        uploads: Arc<FileUploadService>,
        quota: Arc<StorageUsageService>,
        authz: Arc<PgAclEngine>,
        limit: u64,
    ) -> Self {
        Self {
            blobs,
            files,
            folders,
            uploads,
            quota,
            authz,
            limit,
            workers: Arc::new(Semaphore::new(2)),
            jobs: Cache::builder()
                .max_capacity(4096)
                .time_to_live(Duration::from_secs(86400))
                .build(),
        }
    }

    async fn require_source(&self, caller: Uuid, file: Uuid) -> Result<()> {
        self.authz
            .require(
                Subject::User(caller),
                Permission::Read,
                Resource::File(file),
            )
            .await
    }

    pub async fn start_with_perms(
        self: &Arc<Self>,
        caller: Uuid,
        file: Uuid,
        name: &str,
    ) -> Result<Uuid> {
        let name = zip_reader::component(name)?;
        self.require_source(caller, file).await?;
        let source = self.files.get_file(&file.to_string()).await?;
        if !source.name().to_ascii_lowercase().ends_with(".zip") {
            return Err(DomainError::validation_error("Select a ZIP file"));
        }
        let parent = source
            .folder_id()
            .and_then(|id| Uuid::parse_str(id).ok())
            .ok_or_else(|| DomainError::validation_error("ZIP must have a parent folder"))?;
        self.authz
            .require(
                Subject::User(caller),
                Permission::Create,
                Resource::Folder(parent),
            )
            .await?;
        let permit = self.workers.clone().try_acquire_owned().map_err(|_| {
            DomainError::new(
                ErrorKind::Conflict,
                "ZIP",
                "Extraction workers are busy. Try again shortly.",
            )
        })?;
        let size = source.size();
        let hash = source.content_hash().to_owned();
        let id = Uuid::new_v4();
        self.jobs.insert(
            id,
            Job {
                caller,
                file,
                state: State::Running,
            },
        );
        let svc = self.clone();
        tokio::spawn(super::folder_pin_service::inherit_web_session(async move {
            let _permit = permit;
            let result = async {
                svc.blobs.add_reference(&hash).await?;
                let worker = svc.clone();
                let source_hash = hash.clone();
                let result = tokio::task::spawn_blocking(
                    super::folder_pin_service::inherit_web_session_blocking(move || {
                        worker.extract(caller, file, parent, &name, &source_hash, size)
                    }),
                )
                .await;
                // Release the snapshot even if the decoder panicked.
                if let Err(err) = svc.blobs.remove_reference(&hash).await {
                    tracing::error!(%err, job_id=%id, "Failed to release ZIP snapshot");
                }
                result
                    .map_err(|_| DomainError::internal_error("ZIP", "Extraction worker stopped"))?
            }
            .await;
            let state = match result {
                Ok(folder) => State::Done(folder),
                Err(err) => {
                    tracing::warn!(job_id=%id, %err, "ZIP extraction failed");
                    State::Failed(err.kind, err.message)
                }
            };
            svc.jobs.insert(
                id,
                Job {
                    caller,
                    file,
                    state,
                },
            );
        }));
        Ok(id)
    }

    pub async fn status_with_perms(&self, caller: Uuid, id: Uuid) -> Result<Option<String>> {
        let job = owned_job(self.jobs.get(&id), caller, id)?;
        self.require_source(caller, job.file).await?;
        match job.state {
            State::Running => Ok(None),
            State::Done(folder) => Ok(Some(folder)),
            State::Failed(kind, message) => Err(DomainError::new(kind, "ZIP", message)),
        }
    }

    async fn mkdir(&self, caller: Uuid, parent: &str, name: &str) -> Result<String> {
        let folder = self
            .folders
            .create_folder_with_perms(
                CreateFolderDto {
                    name: name.to_owned(),
                    parent_id: Some(parent.to_owned()),
                },
                caller,
            )
            .await?;
        Ok(folder.id)
    }

    // The synchronous decoder and its reads run on a blocking worker. Keep
    // the async chunk store backpressured, with no unbounded byte channel.
    fn extract(
        &self,
        caller: Uuid,
        file: Uuid,
        parent: Uuid,
        name: &str,
        hash: &str,
        size: u64,
    ) -> Result<String> {
        let runtime = tokio::runtime::Handle::current();
        let scanning = AtomicBool::new(true);
        let reader = zip_reader::RangeReader::new(size, &scanning, |start, end| {
            // A ZIP read may occur while block_on polls the upload stream.
            tokio::task::block_in_place(|| {
                runtime.block_on(async {
                    let mut stream = self
                        .blobs
                        .read_blob_range_stream(hash, start, Some(end))
                        .await
                        .map_err(io::Error::other)?;
                    let mut data = Vec::with_capacity((end - start) as usize);
                    while let Some(part) = stream.try_next().await? {
                        if part.len() > (end - start) as usize - data.len() {
                            return Err(io::Error::other("Invalid ZIP range length"));
                        }
                        data.extend_from_slice(&part);
                    }
                    Ok(data)
                })
            })
        });
        let mut archive = ZipArchive::new(reader).map_err(zip_reader::invalid_zip)?;
        let plan = zip_reader::plan(&mut archive, self.limit)?;
        scanning.store(false, std::sync::atomic::Ordering::Relaxed);
        runtime.block_on(async {
            self.require_source(caller, file).await?;
            self.quota
                .check_upload_quotas_by_folder(caller, parent, plan.total)
                .await?;
            let root = self.mkdir(caller, &parent.to_string(), name).await?;
            let mut folders = HashMap::new();
            for entry in plan.entries {
                self.require_source(caller, file).await?;
                let mut destination = root.clone();
                let mut parts = entry.path.split('/').peekable();
                let mut path = String::new();
                while let Some(part) = parts.next() {
                    if parts.peek().is_none() && !entry.directory {
                        let input = archive
                            .by_index(entry.index)
                            .map_err(zip_reader::invalid_zip)?;
                        self.store_entry(caller, file, &destination, part, input, entry.size)
                            .await?;
                        break;
                    }
                    path.push('/');
                    path.push_str(part);
                    if !folders.contains_key(&path) {
                        let child = self.mkdir(caller, &destination, part).await?;
                        folders.insert(path.clone(), child);
                    }
                    destination.clone_from(&folders[&path]);
                }
            }
            Ok(root)
        })
    }

    async fn store_entry(
        &self,
        caller: Uuid,
        file: Uuid,
        folder: &str,
        name: &str,
        input: impl io::Read + Send,
        size: u64,
    ) -> Result<()> {
        let fid = Uuid::parse_str(folder).map_err(|_| DomainError::not_found("Folder", folder))?;
        let mut prefix = Vec::new();
        let source = zip_reader::checked_stream(input, size).inspect_ok(|bytes| {
            prefix.extend_from_slice(&bytes[..bytes.len().min(MAGIC_BYTES_LEN - prefix.len())]);
        });
        let result = self.blobs.store_from_stream(source, None).await?;
        // The write repository owns compensation once registration starts.
        // Until then, a revoked grant or a quota race must release our pin.
        let check = async {
            self.require_source(caller, file).await?;
            self.authz
                .require(
                    Subject::User(caller),
                    Permission::Create,
                    Resource::Folder(fid),
                )
                .await?;
            self.quota
                .check_upload_quotas_by_folder(caller, fid, size)
                .await
        }
        .await;
        if let Err(err) = check {
            self.blobs.release_uncommitted(result.hash()).await;
            return Err(err);
        }
        let blob = StoredBlob {
            hash: result.hash().to_owned(),
            size: result.size(),
            is_new_blob: !result.was_deduplicated(),
        };
        self.uploads
            .upload_file_streaming(
                name.to_owned(),
                Some(folder.to_owned()),
                refine_content_type(&prefix, name, "application/octet-stream"),
                blob,
                caller,
                None,
            )
            .await?;
        Ok(())
    }
}

fn owned_job(job: Option<Job>, caller: Uuid, id: Uuid) -> Result<Job> {
    job.filter(|j| j.caller == caller).ok_or_else(|| {
        tracing::info!(target: "audit", event="zip_extraction.rejected", reason="job_not_visible",
            caller_id=%caller, job_id=%id, "ZIP extraction job is not visible to caller");
        DomainError::not_found("Extraction", id.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // A guessed job id must not reveal another caller's folder or failure.
    #[test]
    fn job_status_is_private() {
        let owner = Uuid::new_v4();
        let id = Uuid::new_v4();
        let job = Job {
            caller: owner,
            file: Uuid::new_v4(),
            state: State::Done("result".into()),
        };
        for hidden in [None, Some(job.clone())] {
            assert!(
                matches!(owned_job(hidden, Uuid::new_v4(), id), Err(err) if err.kind == ErrorKind::NotFound)
            );
        }
        assert!(owned_job(Some(job), owner, id).is_ok());
    }
}
