//! Host-independent ledger services and JSON command entry points.

mod budget_cash_flow;
pub mod dispatch;
pub mod dto;
pub mod fx_sync;
pub mod git_backup;
pub mod mapper;
pub mod service;
mod session;

pub use dispatch::{dispatch_async, dispatch_async_pinned, dispatch_sync, is_async_command};
pub use dto::{GitBackupStatusDto, SnapshotPublishedEvent, WorkspaceStatus};
use session::AppState;
pub use session::{
    AppEvent, EventSink, NoopEventSink, PinnedAsyncSession, RestoreWarning, WorkspaceHost,
};

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum AppError {
    #[error("invalid register window: {0}")]
    InvalidRequest(String),
    #[error("{0}")]
    Workspace(String),
    #[error("{0}")]
    Query(String),
}

#[cfg(test)]
mod tests;
