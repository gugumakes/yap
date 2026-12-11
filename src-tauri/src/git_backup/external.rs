use std::path::Path;
use std::process::Command;

/// Open the user's native OS terminal application rooted at `root`.
pub fn open_workspace_in_terminal(root: &Path) -> Result<(), String> {
    if !root.exists() {
        return Err(format!(
            "Workspace directory does not exist: {}",
            root.display()
        ));
    }

    #[cfg(target_os = "macos")]
    {
        let status = Command::new("open")
            .arg("-a")
            .arg("Terminal")
            .arg(root)
            .status()
            .map_err(|e| format!("Failed to launch macOS Terminal: {e}"))?;
        if !status.success() {
            return Err(format!("macOS Terminal launcher exited with {status}"));
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        if Command::new("wt").arg("-d").arg(root).spawn().is_ok() {
            return Ok(());
        }
        Command::new("cmd")
            .args(["/C", "start", "", "cmd.exe", "/K"])
            .current_dir(root)
            .spawn()
            .map_err(|e| format!("Failed to launch Windows terminal: {e}"))?;
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let candidates: &[(&str, &[&str])] = &[
            ("x-terminal-emulator", &[]),
            ("gnome-terminal", &[]),
            ("konsole", &[]),
            ("xfce4-terminal", &[]),
            ("alacritty", &[]),
            ("kitty", &[]),
        ];
        for (bin, args) in candidates {
            if Command::new(bin)
                .args(*args)
                .current_dir(root)
                .spawn()
                .is_ok()
            {
                return Ok(());
            }
        }
        Err("Could not find a supported terminal emulator on PATH.".to_string())
    }
}

/// Open the workspace directory in the user's native file manager (Finder / Explorer / xdg-open).
pub fn open_workspace_in_folder(root: &Path) -> Result<(), String> {
    if !root.exists() {
        return Err(format!(
            "Workspace directory does not exist: {}",
            root.display()
        ));
    }

    #[cfg(target_os = "macos")]
    {
        let status = Command::new("open")
            .arg(root)
            .status()
            .map_err(|e| format!("Failed to open workspace in Finder: {e}"))?;
        if !status.success() {
            return Err(format!("Finder launcher exited with {status}"));
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(root)
            .spawn()
            .map_err(|e| format!("Failed to open workspace in Explorer: {e}"))?;
        Ok(())
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(root)
            .spawn()
            .map_err(|e| format!("Failed to open workspace folder with xdg-open: {e}"))?;
        Ok(())
    }
}
