//! One mouse per display: a lock file `<dir>/<display>.lock`, held while a post runs.

use std::fs::{File, OpenOptions, TryLockError};
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use crate::protocol::{Code, Error, Result};

/// The lock is held until this is dropped.
pub struct DisplayLock {
    _file: File,
}

/// How often a waiting caller tries the lock again. `flock` has no timeout of its own.
const RETRY: Duration = Duration::from_millis(20);

/// Waits up to `wait` for the lock. `stop` is asked between two tries, so a takeover, a double
/// Escape or a signal ends the wait with its own error.
pub fn acquire(
    dir: &Path,
    display: &str,
    wait: Duration,
    stop: &dyn Fn() -> Result<()>,
) -> Result<DisplayLock> {
    std::fs::create_dir_all(dir).map_err(|e| {
        Error::new(
            Code::Helper,
            format!("cannot create {}: {e}", dir.display()),
        )
    })?;
    // A DISPLAY value can hold a socket path (`/tmp/launch-x/org.xquartz:0`).
    let name = format!("{}.lock", display.replace('/', "_"));
    let path = dir.join(name);
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .map_err(|e| Error::new(Code::Helper, format!("cannot open {}: {e}", path.display())))?;
    let deadline = Instant::now() + wait;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(DisplayLock { _file: file }),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                stop()?;
                thread::sleep(RETRY);
            }
            Err(TryLockError::WouldBlock) => {
                return Err(Error::new(
                    Code::Busy,
                    format!("another caller holds the input of display {display}"),
                ));
            }
            Err(TryLockError::Error(e)) => {
                return Err(Error::new(
                    Code::Helper,
                    format!("cannot lock {}: {e}", path.display()),
                ));
            }
        }
    }
}

/// Recovery can release input from a previous process. Only the server owning
/// the private Xvfb may request it (see startVirtualDisplay in turno-browser).
#[cfg(target_os = "linux")]
pub fn private_display(dir: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;

    let Ok(folder) = std::fs::symlink_metadata(dir) else {
        return false;
    };
    let Some(name) = dir.file_name() else {
        return false;
    };
    let auth = dir.join("auth");
    // SAFETY: these calls only read process identifiers.
    let (uid, parent) = unsafe { (libc::geteuid(), libc::getppid()) };
    folder.is_dir()
        && folder.uid() == uid
        && folder.mode() & 0o777 == 0o700
        && name.as_encoded_bytes().starts_with(b"turno-xvfb-")
        && std::env::var_os("XAUTHORITY").as_deref() == Some(auth.as_os_str())
        && std::fs::symlink_metadata(auth).is_ok_and(|m| m.is_file() && m.uid() == uid)
        && std::fs::read_to_string(dir.join("owner")).is_ok_and(|s| s == parent.to_string())
}

#[cfg(not(target_os = "linux"))]
pub fn private_display(_dir: &Path) -> bool {
    false
}
