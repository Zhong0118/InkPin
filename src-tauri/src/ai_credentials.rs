//! The reference in ai-local.json is a lookup hint, never authority to read a
//! different endpoint's credential. Recompute it before every store operation.
use sha2::{Digest, Sha256};
use std::path::Path;

pub fn reference(app_id: &str, directory: &Path, endpoint: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(app_id);
    hash.update([0, cfg!(debug_assertions) as u8]);
    hash.update(directory.as_os_str().as_encoded_bytes());
    hash.update([0]);
    hash.update(endpoint);
    format!("InkPin.AI.{:x}", hash.finalize())
}

pub trait Credentials {
    fn read(&self, name: &str) -> Result<String, ()>;
    fn write(&self, name: &str, key: &str) -> Result<(), ()>;
    fn delete(&self, name: &str) -> Result<(), ()>;
}

pub struct System;

#[cfg(target_os = "macos")]
impl Credentials for System {
    fn read(&self, name: &str) -> Result<String, ()> {
        let bytes =
            security_framework::passwords::get_generic_password(name, "API Key").map_err(|_| ())?;
        String::from_utf8(bytes).map_err(|_| ())
    }
    fn write(&self, name: &str, key: &str) -> Result<(), ()> {
        security_framework::passwords::set_generic_password(name, "API Key", key.as_bytes())
            .map_err(|_| ())
    }
    fn delete(&self, name: &str) -> Result<(), ()> {
        match security_framework::passwords::delete_generic_password(name, "API Key") {
            Ok(()) => Ok(()),
            Err(e) if e.code() == -25300 => Ok(()), // errSecItemNotFound
            Err(_) => Err(()),
        }
    }
}

#[cfg(windows)]
mod windows_store {
    use super::*;
    use windows::{
        core::{HSTRING, PWSTR},
        Win32::{Foundation::ERROR_NOT_FOUND, Security::Credentials::*},
    };

    impl Credentials for System {
        fn read(&self, name: &str) -> Result<String, ()> {
            let mut raw = std::ptr::null_mut();
            // CredentialBlob is owned by CredReadW until CredFree; copy before freeing.
            unsafe {
                CredReadW(&HSTRING::from(name), CRED_TYPE_GENERIC, None, &mut raw)
                    .map_err(|_| ())?;
                let entry = &*raw;
                let result = if entry.CredentialBlob.is_null() || entry.CredentialBlobSize == 0 {
                    Err(())
                } else {
                    let bytes = std::slice::from_raw_parts(
                        entry.CredentialBlob,
                        entry.CredentialBlobSize as usize,
                    );
                    String::from_utf8(bytes.to_vec()).map_err(|_| ())
                };
                CredFree(raw.cast());
                result
            }
        }
        fn write(&self, name: &str, key: &str) -> Result<(), ()> {
            let mut target: Vec<u16> = name.encode_utf16().chain([0]).collect();
            let entry = CREDENTIALW {
                Type: CRED_TYPE_GENERIC,
                TargetName: PWSTR(target.as_mut_ptr()),
                CredentialBlobSize: key.len().try_into().map_err(|_| ())?,
                CredentialBlob: key.as_ptr().cast_mut(),
                Persist: CRED_PERSIST_LOCAL_MACHINE,
                ..Default::default()
            };
            // CredWriteW copies the input while both buffers are alive.
            unsafe { CredWriteW(&entry, 0) }.map_err(|_| ())
        }
        fn delete(&self, name: &str) -> Result<(), ()> {
            match unsafe { CredDeleteW(&HSTRING::from(name), CRED_TYPE_GENERIC, None) } {
                Ok(()) => Ok(()),
                Err(e) if e.code() == ERROR_NOT_FOUND.to_hresult() => Ok(()),
                Err(_) => Err(()),
            }
        }
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
impl Credentials for System {
    fn read(&self, _: &str) -> Result<String, ()> {
        Err(())
    }
    fn write(&self, _: &str, _: &str) -> Result<(), ()> {
        Err(())
    }
    fn delete(&self, _: &str) -> Result<(), ()> {
        Err(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reference_is_private_and_scoped_to_app_environment_and_path() {
        let url = "https://example.org/v1";
        let here = Path::new("production");
        let key = reference("app", here, url);
        assert!(!key.contains("example"));
        assert_ne!(key, reference("preview", here, url));
        assert_ne!(key, reference("app", Path::new("isolated"), url));
        assert_ne!(key, reference("app", here, "https://example.org/v2"));
    }
}
