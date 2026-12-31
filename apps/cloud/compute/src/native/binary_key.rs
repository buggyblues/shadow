use anyhow::{ensure, Result};
use std::{
    fs::File,
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};
use zeroize::Zeroizing;
pub(crate) fn read_key(path: &Path) -> Result<Zeroizing<[u8; 32]>> {
    ensure!(path.is_absolute(), "an absolute key path is required");
    let mut file = File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file()
            && meta.len() == 32
            && meta.nlink() == 1
            && meta.uid() == unsafe { libc::geteuid() }
            && meta.mode() & 0o077 == 0,
        "expected a private key file"
    );
    let mut buf = Zeroizing::new([0u8; 32]);
    file.read_exact(&mut *buf)?;
    Ok(buf)
}
