# ledger-app

Use a shared `Arc<WorkspaceHost>` for the life of the client. Default features are empty.
Enable `specta` when exporting desktop type information. Run
`cargo doc -p ledger-app --no-deps --open` to browse the public methods and
[DTOs](src/dto.rs). The [NSH modules](../../ext/yap-native/src) call the typed
methods directly, including snapshot-consistent dashboard and register reads.

`open_default` checks `YAP_WORKSPACE`, then `MONEY_WORKSPACE`, then
`config_dir/last-workspace.json`. The fallback is `fallback_data_dir/workspace`
with support for the legacy `app.money.ledger` directory. Read the one-shot
warning after opening. It serializes as `{"reason":"…","fallbackRoot":"…"}`.

In tests, use `open_default_with_override(config, data, None, sink)` with both
directories under a `TempDir`. This reads the supplied config's preference and
falls back to `data/workspace`. It skips both environment variables and the
legacy lookup. Pass `Some(root)` to override the preference.

## Queueing and retiring sessions

For the six commands identified by `is_async_command`, register the operation
on the submitting thread before calling `spawn`. Move the guard and owned
strings into the task.

```rust
let session = host.begin_async_op()?;
let task = runtime.spawn(async move {
    ledger_app::dispatch_async_pinned(session, &cmd, &args_json).await
});
```

`dispatch_async(host, &cmd, &args_json).await` still works for direct callers.
It reserves the session when the future is constructed. If that construction
happens inside a queued task, it is too late to protect the submission.
Switches use `switch_workspace_to` or the ordinary dispatchers without a pin.
An outstanding registration prevents switching until released. A running
blocking Git job retains its registration even if its caller is cancelled.

Call `host.invalidate_events()` when retiring a host, before replacing it
or releasing its last bridge reference. This permanently silences its sinks
even while another owner keeps it alive. Drop also invalidates automatically.
A normal in-host switch rotates the session ID automatically.

The sink may be called on a watcher, Git or command thread. Queue events and
deliver them on the JS thread. Avoid synchronous calls back into the host.
The event shape is `{"type":"snapshotPublished","payload":{"snapshotVersion":42}}`.
`validityChanged` and `gitBackupStatusChanged` carry their status objects directly.

## JSON calls and typed methods

Pass an object, or an empty string for `{}`.
An unknown top-level key is an error. Money uses decimal strings. On success parse the
returned JSON once. Unit serializes to `null`. On failure pass the error string to the caller.

Use `is_async_command` to choose the dispatcher. The six async commands need a Tokio
runtime with I/O and time enabled for network requests. The remaining 45 run without
a runtime. Both dispatchers accept `switch_workspace` with a selected directory path.
An unchanged path returns `false`. Retry a switch after any active Git or FX request
finishes. The desktop host handles the folder picker and localization itself.

The [command declarations](src/dispatch.rs) define the JSON and Tauri signatures
together. Use the Rust method name as the command and convert its argument names
to camelCase. For example, `delete_transaction` takes
`{"expectedVersion":42,"id":7}`. An `Option` argument accepts null or omission.
The JSON adapter also accepts an optional `locale` on `get_workspace_summary`
and `switch_workspace`. The latter requires a `path`.
