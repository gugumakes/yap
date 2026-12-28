//! JSON boundary used by in-process clients. Only the outer argument object
//! is defined here. Nested inputs and results share the desktop DTOs.
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::{dto::*, service::ledger_commands, PinnedAsyncSession, WorkspaceHost};

fn decode<'a, T: Deserialize<'a>>(cmd: &str, args: &'a str) -> Result<T, String> {
    let args = args.trim();
    let args = if args.is_empty() { "{}" } else { args };
    if !args.starts_with('{') {
        return Err(format!("{cmd}: expected a JSON argument object"));
    }
    serde_json::from_str(args).map_err(|e| format!("{cmd}: {e}"))
}

fn encode(value: impl Serialize) -> Result<String, String> {
    serde_json::to_string(&value).map_err(|e| e.to_string())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SummaryArgs {
    #[serde(rename = "locale")]
    _locale: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SwitchArgs {
    path: PathBuf,
    #[serde(rename = "locale")]
    _locale: Option<String>,
}

// Each declaration produces both the exact command name and its argument
// deserializer. The typed call checks argument order and types at compile time.
macro_rules! commands {
    (
        sync { $( $sync:ident ( $( $skey:ident : $sty:ty ),* ) -> $sout:ty; )* }
        async { $( $async:ident ( $( $akey:ident : $aty:ty ),* ) -> $aout:ty; )* }
    ) => {
        #[cfg(test)]
        const SYNC_COMMANDS: &[&str] = &["get_workspace_summary", "switch_workspace", $(stringify!($sync)),*];
        #[cfg(test)]
        const ASYNC_COMMANDS: &[&str] = &[$(stringify!($async)),*];

        impl WorkspaceHost {
            // Pin on the caller thread, even when the future waits in a task queue.
            $(
                pub fn $async(
                    &self, $( $akey: $aty ),*
                ) -> impl Future<Output = Result<$aout, String>> + Send {
                    let session = self.begin_async_op();
                    async move { session?.$async($( $akey ),*).await }
                }
            )*
        }

        pub fn is_async_command(cmd: &str) -> bool {
            matches!(cmd, $(stringify!($async))|*)
        }

        pub fn dispatch_sync(host: &WorkspaceHost, cmd: &str, args_json: &str) -> Result<String, String> {
            match cmd {
                "get_workspace_summary" => {
                    decode::<SummaryArgs>(cmd, args_json)?;
                    encode(host.get_workspace_summary()?)
                }
                "switch_workspace" => {
                    let args: SwitchArgs = decode(cmd, args_json)?;
                    encode(host.switch_workspace_to(&args.path)?)
                }
                $(stringify!($sync) => {
                    #[derive(Deserialize)]
                    #[serde(rename_all = "camelCase", deny_unknown_fields)]
                    struct Args { $( $skey: $sty, )* }
                    let Args { $( $skey, )* } = decode(cmd, args_json)?;
                    let result: $sout = host.$sync($( $skey ),*)?;
                    encode(result)
                })*
                _ if is_async_command(cmd) => Err(format!("{cmd} requires dispatch_async")),
                _ => Err(format!("Unknown command: {cmd}")),
            }
        }

        /// Consume an operation registered by WorkspaceHost::begin_async_op before enqueueing.
        pub async fn dispatch_async_pinned(
            session: PinnedAsyncSession,
            cmd: &str,
            args_json: &str,
        ) -> Result<String, String> {
            match cmd {
                $(stringify!($async) => {
                    #[derive(Deserialize)]
                    #[serde(rename_all = "camelCase", deny_unknown_fields)]
                    struct Args { $( $akey: $aty, )* }
                    let Args { $( $akey, )* } = decode(cmd, args_json)?;
                    let result: $aout = session.$async($( $akey ),*).await?;
                    encode(result)
                })*
                _ => Err(format!("Unknown async command: {cmd}")),
            }
        }
    };
}

/// Awaitable like an async fn, but registers on construction, before first poll.
/// When constructing the call *inside* a spawned task, pin outside that task
/// with begin_async_op and pass the guard to dispatch_async_pinned instead.
pub fn dispatch_async<'a>(
    host: Arc<WorkspaceHost>,
    cmd: &'a str,
    args_json: &'a str,
) -> impl Future<Output = Result<String, String>> + Send + 'a {
    let operation = (cmd != "switch_workspace").then(|| host.begin_async_op());
    async move {
        if let Some(session) = operation {
            return dispatch_async_pinned(session?, cmd, args_json).await;
        }
        let args: SwitchArgs = decode(cmd, args_json)?;
        let switched = tokio::task::spawn_blocking(move || host.switch_workspace_to(&args.path))
            .await
            .map_err(|e| e.to_string())??;
        encode(switched)
    }
}

ledger_commands!(commands);

#[cfg(test)]
mod tests;
