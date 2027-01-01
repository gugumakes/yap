# Get started

Already running YAP? Skip to [opening a ledger](#workspace).

## Run from source

Install Git, [Bun](https://bun.sh/), [Rust](https://rustup.rs/) and the [Native Shell platform dependencies](https://nsh.dev/docs/installation). The first launch can take several minutes while Rust dependencies compile.

```sh
git clone https://github.com/gugumakes/yap.git
cd yap
bun install --frozen-lockfile
bun run dev
```

## Explore the sample ledger {#sample}

Quit YAP and run these commands in a POSIX shell from the repository root. Your practice entries will be saved in a temporary copy of the sample ledger.

```sh
sample="$(mktemp -d)"
cp -R tests/fixtures/sample/. "$sample/"
YAP_WORKSPACE="$sample" bun run preview
```

Set the viewing date to `2026-11-30` and try [recording lunch](./transactions). Repeat the commands for a fresh copy. To return to your own ledger, quit and run `bun run dev`.

## Open or create a ledger {#workspace}

1. Open **Settings** below Git in the sidebar and choose **Switch workspace**.
2. Choose an empty directory to create a ledger, or the folder containing `workspace.toml` to reopen one. Keep it outside the application source tree.
3. Check the workspace name before [adding your first transaction](./transactions). Quit and reopen YAP to verify it remembers the folder.

YAP starts with a workspace in its app data directory on first use. A launch with `YAP_WORKSPACE` overrides the remembered path. [Back up the whole folder](./workspace) before moving it.
