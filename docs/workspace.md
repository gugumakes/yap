# Backup and sync

## Make and test a copy

1. Finish editing and close YAP. Copy the entire workspace, including hidden files, to a private location. Name the copy with today's date.
2. To test a restore, make a separate working copy of the backup. Keep the original backup untouched. If it has remote sync configured, disconnect from the network before opening it and check sync settings before reconnecting.
3. Open the working copy via **Switch workspace…**. Check the latest payment, an older month's balance and a budget split. Switch back to your normal folder after the test.

Before downgrading, save a copy of the current folder and restore the complete pre-upgrade backup separately. Mixing old journals and new settlement files can break links.

## Set up Git history on desktop

Install the Git CLI and configure your commit name and email. From the workspace menu choose **Git backup & sync…**. Check the folder and repository status. Choose **Initialize Git Backup** for a new repository, then enable backups and save settings.

- **Local only** keeps commits on this computer. Keep another copy on separate storage.
- **Remote sync** requires a private remote, an upstream branch and working Git credentials. Configure these with Git, review the destination, then choose **Sync Now**. Never use the public YAP code repository for financial data.
- The commit delay is in seconds. The sync interval is in minutes. Setting either timer to zero turns that timer off.

## Handle a conflict

Authentication errors can leave local editing available. Check Git access and retry sync. If histories diverge, editing can be locked. Save an independent copy first. Review the files and validation results. Merge only when both sets of changes belong together and YAP allows it. For conflicts, resolve them in Git, then select **Re-check Status**. **Keep Local** and **Use Remote** choose one side, so verify what each contains before continuing.
