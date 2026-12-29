use crate::common::di::AppState;
use crate::interfaces::{errors::AppError, middleware::auth::AuthUser};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use utoipa::ToSchema;
use uuid::Uuid;

#[derive(Deserialize, ToSchema)]
pub struct ExtractZipRequest {
    pub folder_name: String,
}

#[derive(Serialize, ToSchema)]
pub struct ExtractionStatus {
    pub job_id: Uuid,
    pub folder_id: Option<String>,
}

#[utoipa::path(
    post, path = "/api/files/{id}/extract",
    params(("id" = Uuid, Path, description = "ZIP file ID")),
    request_body = ExtractZipRequest,
    responses(
        (status = 202, description = "Extraction started", body = ExtractionStatus),
        (status = 400, description = "Invalid ZIP or folder name", body = crate::interfaces::errors::ApiErrorBody),
        (status = 404, description = "File or destination unavailable", body = crate::interfaces::errors::ApiErrorBody),
        (status = 409, description = "Extraction workers busy", body = crate::interfaces::errors::ApiErrorBody)
    ), security(("bearerAuth" = [])), tag = "files"
)]
pub async fn extract_zip(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(id): Path<Uuid>,
    Json(body): Json<ExtractZipRequest>,
) -> axum::response::Result<impl IntoResponse> {
    let job_id = state
        .applications
        .zip_extraction_service
        .start_with_perms(user.id, id, &body.folder_name)
        .await
        .map_err(AppError::from)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(ExtractionStatus {
            job_id,
            folder_id: None,
        }),
    ))
}

#[utoipa::path(
    get, path = "/api/files/extractions/{job_id}",
    params(("job_id" = Uuid, Path, description = "Extraction job ID")),
    responses(
        (status = 200, description = "Extraction finished", body = ExtractionStatus),
        (status = 202, description = "Extraction running", body = ExtractionStatus),
        (status = 400, description = "Invalid or unsupported archive", body = crate::interfaces::errors::ApiErrorBody),
        (status = 404, description = "Job unavailable", body = crate::interfaces::errors::ApiErrorBody),
        (status = 409, description = "Destination already exists", body = crate::interfaces::errors::ApiErrorBody),
        (status = 507, description = "Storage quota exceeded", body = crate::interfaces::errors::ApiErrorBody)
    ), security(("bearerAuth" = [])), tag = "files"
)]
pub async fn extraction_status(
    State(state): State<Arc<AppState>>,
    user: AuthUser,
    Path(job_id): Path<Uuid>,
) -> axum::response::Result<impl IntoResponse> {
    let folder_id = state
        .applications
        .zip_extraction_service
        .status_with_perms(user.id, job_id)
        .await
        .map_err(AppError::from)?;
    let status = if folder_id.is_some() {
        StatusCode::OK
    } else {
        StatusCode::ACCEPTED
    };
    Ok((
        status,
        [(axum::http::header::CACHE_CONTROL, "private, no-store")],
        Json(ExtractionStatus { job_id, folder_id }),
    ))
}
