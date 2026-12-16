use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use hkdf::Hkdf;
use hmac::Hmac;
use pbkdf2::pbkdf2;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use subtle::ConstantTimeEq;

/// OWASP recommendation for PBKDF2-HMAC-SHA256. Keep in sync with `src/services/rustBridge.ts`.
pub const PBKDF2_ITERATIONS: u32 = 600_000;
pub const KEY_LEN: usize = 32; // 256 bits
pub const NONCE_LEN: usize = 12; // 96 bits
pub const SALT_LEN: usize = 16; // 128 bits
pub const MIN_PASSPHRASE_LEN: usize = 8;
/// Soft cap for session encrypt/decrypt payloads (IPC + memory).
pub const MAX_SESSION_BYTES: usize = 32 * 1024 * 1024;
/// Chunk size for path-based streaming vault encryption (no IPC base64).
pub const STREAM_CHUNK_SIZE: usize = 1024 * 1024;
const STREAM_MAGIC_V1: &[u8; 8] = b"CBSTRM01";
const STREAM_MAGIC_V2: &[u8; 8] = b"CBSTRM02";
const STREAM_V2_HEADER_LEN: usize = 8 + SALT_LEN + 4;
/// Upper bound on the chunk size a CBSTRM02 header may declare (bounds decrypt memory).
const STREAM_V2_MAX_CHUNK_SIZE: u64 = 16 * 1024 * 1024;
const STREAM_V2_KEY_INFO: &[u8] = b"CBSTRM02-file-key";
const GCM_TAG_LEN: u64 = 16;
/// Domain-separation label mixed into the file-encryption key derivation. The "aethercloud" prefix is
/// the app's original name. It is part of the derived key, so changing it (or the verifier label in
/// `verifier_hash`) would make every existing vault and encrypted file undecryptable. The interop
/// fixture and the Web Crypto implementation in `scripts/cross-crypto-roundtrip.mts` use the same strings.
const SESSION_KEY_DOMAIN: &[u8] = b"aethercloud-file-session";

#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncryptedAsset {
    pub ciphertext: String,
    pub nonce: String,
    pub salt: String,
    pub key_fingerprint: String,
    pub sha256_checksum: String,
}

#[derive(Debug, thiserror::Error)]
pub enum CryptoError {
    #[error("Encryption failed")]
    EncryptionFailure,
    #[error("Decryption failed - invalid key or corrupted payload")]
    DecryptionFailure,
    #[error("Hex encoding error")]
    HexError(#[from] hex::FromHexError),
    #[error("Invalid nonce length")]
    InvalidNonce,
    #[error("Passphrase must be at least {MIN_PASSPHRASE_LEN} characters")]
    WeakPassphrase,
    #[error("Payload exceeds the {MAX_SESSION_BYTES} byte session limit")]
    PayloadTooLarge,
    #[error("Invalid session key length")]
    InvalidKey,
    #[error("Invalid stream ciphertext")]
    InvalidStream,
    #[error("That is not a valid recovery key. Check it for typos.")]
    InvalidRecoveryKey,
    #[error("I/O error: {0}")]
    Io(String),
    #[error("Cancelled")]
    Cancelled,
}

/// Reject empty or short passphrases.
pub fn validate_passphrase(passphrase: &str) -> Result<(), CryptoError> {
    if passphrase.chars().count() < MIN_PASSPHRASE_LEN {
        return Err(CryptoError::WeakPassphrase);
    }
    Ok(())
}

/// Stored proof of the vault passphrase. It never holds the encryption key.
/// It records its own iteration count, so the default can be raised later without locking users out.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PassphraseVerifier {
    iterations: u32,
    #[serde(with = "hex_array_16")]
    salt: [u8; SALT_LEN],
    #[serde(with = "hex_array_32")]
    hash: [u8; KEY_LEN],
}

impl PassphraseVerifier {
    pub fn iterations(&self) -> u32 {
        self.iterations
    }

    pub fn salt(&self) -> &[u8; SALT_LEN] {
        &self.salt
    }

    #[cfg(test)]
    pub fn hash(&self) -> &[u8; KEY_LEN] {
        &self.hash
    }
}

macro_rules! hex_array_module {
    ($name:ident, $len:expr) => {
        pub(crate) mod $name {
            use serde::{Deserialize, Deserializer, Serializer};

            pub fn serialize<S: Serializer>(bytes: &[u8; $len], s: S) -> Result<S::Ok, S::Error> {
                s.serialize_str(&hex::encode(bytes))
            }

            pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<[u8; $len], D::Error> {
                let text = String::deserialize(d)?;
                let bytes = hex::decode(text).map_err(serde::de::Error::custom)?;
                bytes
                    .try_into()
                    .map_err(|_| serde::de::Error::custom("wrong byte length"))
            }
        }
    };
}
hex_array_module!(hex_array_12, 12);
hex_array_module!(hex_array_16, 16);
hex_array_module!(hex_array_32, 32);

fn verifier_hash(passphrase: &str, salt: &[u8; SALT_LEN], iterations: u32) -> [u8; KEY_LEN] {
    // Domain separation: the verifier differs from the encryption key. Never rename this label (see
    // `SESSION_KEY_DOMAIN`): saved vaults check passphrases against hashes made with it.
    let mut domain_salt = b"aethercloud-vault-verifier".to_vec();
    domain_salt.extend_from_slice(salt);
    derive_key_with(passphrase, &domain_salt, iterations)
}

pub fn create_verifier(passphrase: &str) -> Result<PassphraseVerifier, CryptoError> {
    validate_passphrase(passphrase)?;
    let mut salt = [0u8; SALT_LEN];
    rand::thread_rng().fill_bytes(&mut salt);
    let hash = verifier_hash(passphrase, &salt, PBKDF2_ITERATIONS);
    Ok(PassphraseVerifier { iterations: PBKDF2_ITERATIONS, salt, hash })
}

/// Constant-time check of a passphrase against a verifier.
pub fn verify_passphrase(verifier: &PassphraseVerifier, passphrase: &str) -> bool {
    if verifier.iterations == 0 {
        return false;
    }
    let candidate = verifier_hash(passphrase, &verifier.salt, verifier.iterations);
    candidate.ct_eq(&verifier.hash).into()
}

/// Derive AES-256 key from passphrase and salt using PBKDF2-HMAC-SHA256
pub fn derive_key(passphrase: &str, salt: &[u8]) -> [u8; KEY_LEN] {
    derive_key_with(passphrase, salt, PBKDF2_ITERATIONS)
}

pub(crate) fn derive_key_with(passphrase: &str, salt: &[u8], iterations: u32) -> [u8; KEY_LEN] {
    let mut key = [0u8; KEY_LEN];
    pbkdf2::<Hmac<Sha256>>(passphrase.as_bytes(), salt, iterations, &mut key)
        .expect("PBKDF2 key derivation failed");
    key
}

/// File-encryption session key. Domain-separated from the vault verifier so the
/// verifier hash can never decrypt file blobs. Stable across unlocks for the same
/// passphrase + verifier salt.
pub fn derive_session_key(
    passphrase: &str,
    verifier_salt: &[u8; SALT_LEN],
    iterations: u32,
) -> [u8; KEY_LEN] {
    let mut domain_salt = SESSION_KEY_DOMAIN.to_vec();
    domain_salt.extend_from_slice(verifier_salt);
    derive_key_with(passphrase, &domain_salt, iterations)
}

/// Encrypt with a raw AES-256 key and caller-supplied salt/nonce (interop tests).
/// Salt is stored only; it is not used for key derivation.
pub fn encrypt_with_key_nonce(
    data: &[u8],
    key: &[u8; KEY_LEN],
    salt: &[u8; SALT_LEN],
    nonce_bytes: &[u8; NONCE_LEN],
) -> Result<EncryptedAsset, CryptoError> {
    if data.len() > MAX_SESSION_BYTES {
        return Err(CryptoError::PayloadTooLarge);
    }

    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| CryptoError::InvalidKey)?;
    let nonce = Nonce::from_slice(nonce_bytes);

    let ciphertext = cipher
        .encrypt(nonce, data)
        .map_err(|_| CryptoError::EncryptionFailure)?;

    Ok(EncryptedAsset {
        ciphertext: hex::encode(ciphertext),
        nonce: hex::encode(nonce_bytes),
        salt: hex::encode(salt),
        key_fingerprint: compute_key_fingerprint(key),
        sha256_checksum: compute_sha256(data),
    })
}

/// Encrypt with a raw AES-256 key (vault session key). Salt is random and unused
/// for derivation; it keeps the on-wire format identical to passphrase encrypt.
pub fn encrypt_with_key(data: &[u8], key: &[u8; KEY_LEN]) -> Result<EncryptedAsset, CryptoError> {
    let mut rng = rand::thread_rng();
    let mut salt = [0u8; SALT_LEN];
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rng.fill_bytes(&mut salt);
    rng.fill_bytes(&mut nonce_bytes);
    encrypt_with_key_nonce(data, key, &salt, &nonce_bytes)
}

/// Decrypt a payload produced by `encrypt_with_key`.
pub fn decrypt_with_key(encrypted: &EncryptedAsset, key: &[u8; KEY_LEN]) -> Result<Vec<u8>, CryptoError> {
    let nonce_bytes = hex::decode(&encrypted.nonce)?;
    let ciphertext = hex::decode(&encrypted.ciphertext)?;

    if ciphertext.len() > MAX_SESSION_BYTES + 16 {
        return Err(CryptoError::PayloadTooLarge);
    }
    if nonce_bytes.len() != NONCE_LEN {
        return Err(CryptoError::InvalidNonce);
    }

    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| CryptoError::InvalidKey)?;
    let nonce = Nonce::from_slice(&nonce_bytes);

    cipher
        .decrypt(nonce, ciphertext.as_ref())
        .map_err(|_| CryptoError::DecryptionFailure)
}

/// Result of streaming a file through the vault session key (path → path).
#[derive(Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamEncryptResult {
    pub output_path: String,
    pub salt: String,
    pub key_fingerprint: String,
    pub sha256_checksum: String,
    pub size_bytes: u64,
    pub chunk_count: u32,
    pub algorithm: String,
}

/// Encrypt a file on disk in 1 MiB AES-GCM chunks (CBSTRM02). No size cap (not IPC-bound).
///
/// CBSTRM02 layout (all integers big-endian):
///
/// ```text
/// header (28 bytes) = "CBSTRM02" | salt[16] | chunk_size u32
/// chunk i           = AES-256-GCM ciphertext+tag of up to chunk_size plaintext bytes
/// ```
///
/// Every chunk except the last carries exactly `chunk_size` plaintext bytes; the last carries
/// 0..=chunk_size (an empty file is one empty final chunk). There is no chunk count or length
/// field: the file length determines the chunk layout.
///
/// Per-file key = HKDF-SHA256(ikm = session key, salt = header salt, info = "CBSTRM02-file-key" || header).
/// Chunk nonce  = 7 zero bytes | chunk index u32 | final flag u8 (1 for the last chunk, else 0).
/// Chunk AAD    = header | chunk index u32 | final flag u8.
///
/// The header is bound through the key and the AAD, the index through nonce and AAD, and the
/// final flag through nonce and AAD. Truncation, extension, reordering, duplication, swapped
/// chunks and header edits therefore all fail authentication.
///
/// Output goes to a temp file next to `dst` and is renamed over `dst` only after the whole
/// file was written and synced; any failure removes the temp file.
pub fn encrypt_file_stream(
    src: &Path,
    dst: &Path,
    key: &[u8; KEY_LEN],
) -> Result<StreamEncryptResult, CryptoError> {
    encrypt_file_stream_progress(src, dst, key, &mut |_, _| true)
}

/// Like `encrypt_file_stream`, calling `progress(bytes_done, bytes_total)` after every chunk.
/// Returning `false` from it cancels: the temp file is removed and `CryptoError::Cancelled` returned.
pub fn encrypt_file_stream_progress(
    src: &Path,
    dst: &Path,
    key: &[u8; KEY_LEN],
    progress: &mut dyn FnMut(u64, u64) -> bool,
) -> Result<StreamEncryptResult, CryptoError> {
    let mut salt = [0u8; SALT_LEN];
    rand::thread_rng().fill_bytes(&mut salt);
    encrypt_stream_inner(src, dst, key, &salt, STREAM_CHUNK_SIZE, progress)
}

#[cfg(test)]
fn encrypt_file_stream_with(
    src: &Path,
    dst: &Path,
    key: &[u8; KEY_LEN],
    salt: &[u8; SALT_LEN],
    chunk_size: usize,
) -> Result<StreamEncryptResult, CryptoError> {
    encrypt_stream_inner(src, dst, key, salt, chunk_size, &mut |_, _| true)
}

fn encrypt_stream_inner(
    src: &Path,
    dst: &Path,
    key: &[u8; KEY_LEN],
    salt: &[u8; SALT_LEN],
    chunk_size: usize,
    progress: &mut dyn FnMut(u64, u64) -> bool,
) -> Result<StreamEncryptResult, CryptoError> {
    let header = stream_v2_header(salt, chunk_size as u32);
    let cipher = stream_v2_cipher(key, salt, &header)?;

    let mut input = File::open(src).map_err(io_err)?;
    let source_len = input.metadata().map_err(io_err)?.len();
    let mut out = AtomicOutput::create(dst)?;

    out.write_all(&header)?;
    let mut hasher = Sha256::new();
    let mut cur = vec![0u8; chunk_size];
    let mut next = vec![0u8; chunk_size];
    let mut cur_len = read_full(&mut input, &mut cur)?;
    let mut chunk_count: u32 = 0;
    let mut total: u64 = 0;
    loop {
        let next_len = read_full(&mut input, &mut next)?;
        let is_final = next_len == 0;
        let chunk = &cur[..cur_len];
        hasher.update(chunk);
        total += cur_len as u64;
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&stream_v2_nonce(chunk_count, is_final)),
                Payload {
                    msg: chunk,
                    aad: &stream_v2_aad(&header, chunk_count, is_final),
                },
            )
            .map_err(|_| CryptoError::EncryptionFailure)?;
        out.write_all(&ct)?;
        chunk_count = chunk_count
            .checked_add(1)
            .ok_or(CryptoError::EncryptionFailure)?;
        if !progress(total, source_len.max(total)) {
            return Err(CryptoError::Cancelled);
        }
        if is_final {
            break;
        }
        std::mem::swap(&mut cur, &mut next);
        cur_len = next_len;
    }
    out.commit()?;

    Ok(StreamEncryptResult {
        output_path: dst.to_string_lossy().into_owned(),
        salt: hex::encode(salt),
        key_fingerprint: compute_key_fingerprint(key),
        sha256_checksum: hex::encode(hasher.finalize()),
        size_bytes: total,
        chunk_count,
        algorithm: "AES-256-GCM-STREAM".into(),
    })
}

/// Decrypt a CBSTRM02 file, or a legacy CBSTRM01 file, written by `encrypt_file_stream`.
///
/// Plaintext is written to a temp file next to `dst` and renamed into place only after every
/// chunk authenticated; on any error nothing is left on disk and an existing `dst` is untouched.
pub fn decrypt_file_stream(
    src: &Path,
    dst: &Path,
    key: &[u8; KEY_LEN],
) -> Result<(u64, String), CryptoError> {
    let mut input = File::open(src).map_err(io_err)?;
    let mut magic = [0u8; 8];
    input
        .read_exact(&mut magic)
        .map_err(|_| CryptoError::InvalidStream)?;
    let mut out = AtomicOutput::create(dst)?;
    let result = if &magic == STREAM_MAGIC_V2 {
        decrypt_stream_v2(&mut input, &mut out, key)
    } else if &magic == STREAM_MAGIC_V1 {
        decrypt_stream_v1(&mut input, &mut out, key)
    } else {
        Err(CryptoError::InvalidStream)
    }?;
    out.commit()?;
    Ok(result)
}

fn decrypt_stream_v2(
    input: &mut File,
    out: &mut AtomicOutput,
    key: &[u8; KEY_LEN],
) -> Result<(u64, String), CryptoError> {
    let file_len = input.metadata().map_err(io_err)?.len();
    let mut rest = [0u8; STREAM_V2_HEADER_LEN - 8];
    input
        .read_exact(&mut rest)
        .map_err(|_| CryptoError::InvalidStream)?;
    let mut header = [0u8; STREAM_V2_HEADER_LEN];
    header[..8].copy_from_slice(STREAM_MAGIC_V2);
    header[8..].copy_from_slice(&rest);
    let salt: [u8; SALT_LEN] = header[8..8 + SALT_LEN].try_into().unwrap();
    let chunk_size = u32::from_be_bytes(header[8 + SALT_LEN..].try_into().unwrap()) as u64;
    if chunk_size == 0 || chunk_size > STREAM_V2_MAX_CHUNK_SIZE {
        return Err(CryptoError::InvalidStream);
    }
    let ct_max = chunk_size + GCM_TAG_LEN;
    let body = file_len
        .checked_sub(STREAM_V2_HEADER_LEN as u64)
        .ok_or(CryptoError::InvalidStream)?;
    if body < GCM_TAG_LEN {
        return Err(CryptoError::InvalidStream);
    }
    let chunk_count = body.div_ceil(ct_max);
    let last_len = body - (chunk_count - 1) * ct_max;
    if chunk_count > u32::MAX as u64 || last_len < GCM_TAG_LEN {
        return Err(CryptoError::InvalidStream);
    }

    let cipher = stream_v2_cipher(key, &salt, &header)?;
    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    let mut ct = vec![0u8; ct_max as usize];
    for index in 0..chunk_count as u32 {
        let is_final = u64::from(index) + 1 == chunk_count;
        let len = if is_final { last_len } else { ct_max } as usize;
        input
            .read_exact(&mut ct[..len])
            .map_err(|_| CryptoError::InvalidStream)?;
        let plain = cipher
            .decrypt(
                Nonce::from_slice(&stream_v2_nonce(index, is_final)),
                Payload {
                    msg: &ct[..len],
                    aad: &stream_v2_aad(&header, index, is_final),
                },
            )
            .map_err(|_| CryptoError::DecryptionFailure)?;
        hasher.update(&plain);
        out.write_all(&plain)?;
        total += plain.len() as u64;
    }
    Ok((total, hex::encode(hasher.finalize())))
}

/// Legacy CBSTRM01 reader: `magic | salt | chunk_count u32 LE | (nonce | ct_len u32 LE | ct)*`.
/// Chunks are authenticated individually only; kept so existing `.cbenc` files stay readable.
fn decrypt_stream_v1(
    input: &mut File,
    out: &mut AtomicOutput,
    key: &[u8; KEY_LEN],
) -> Result<(u64, String), CryptoError> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| CryptoError::InvalidKey)?;
    let mut salt = [0u8; SALT_LEN];
    input
        .read_exact(&mut salt)
        .map_err(|_| CryptoError::InvalidStream)?;
    let mut count_buf = [0u8; 4];
    input
        .read_exact(&mut count_buf)
        .map_err(|_| CryptoError::InvalidStream)?;
    let chunk_count = u32::from_le_bytes(count_buf);

    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    for _ in 0..chunk_count {
        let mut nonce_bytes = [0u8; NONCE_LEN];
        input
            .read_exact(&mut nonce_bytes)
            .map_err(|_| CryptoError::InvalidStream)?;
        let mut len_buf = [0u8; 4];
        input
            .read_exact(&mut len_buf)
            .map_err(|_| CryptoError::InvalidStream)?;
        let ct_len = u32::from_le_bytes(len_buf) as usize;
        if ct_len > STREAM_CHUNK_SIZE + 32 {
            return Err(CryptoError::InvalidStream);
        }
        let mut ct = vec![0u8; ct_len];
        input
            .read_exact(&mut ct)
            .map_err(|_| CryptoError::InvalidStream)?;
        let plain = cipher
            .decrypt(Nonce::from_slice(&nonce_bytes), ct.as_ref())
            .map_err(|_| CryptoError::DecryptionFailure)?;
        hasher.update(&plain);
        out.write_all(&plain)?;
        total += plain.len() as u64;
    }
    Ok((total, hex::encode(hasher.finalize())))
}

fn io_err(e: std::io::Error) -> CryptoError {
    CryptoError::Io(e.to_string())
}

fn stream_v2_header(salt: &[u8; SALT_LEN], chunk_size: u32) -> [u8; STREAM_V2_HEADER_LEN] {
    let mut header = [0u8; STREAM_V2_HEADER_LEN];
    header[..8].copy_from_slice(STREAM_MAGIC_V2);
    header[8..8 + SALT_LEN].copy_from_slice(salt);
    header[8 + SALT_LEN..].copy_from_slice(&chunk_size.to_be_bytes());
    header
}

fn stream_v2_cipher(
    key: &[u8; KEY_LEN],
    salt: &[u8; SALT_LEN],
    header: &[u8; STREAM_V2_HEADER_LEN],
) -> Result<Aes256Gcm, CryptoError> {
    let mut info = Vec::with_capacity(STREAM_V2_KEY_INFO.len() + header.len());
    info.extend_from_slice(STREAM_V2_KEY_INFO);
    info.extend_from_slice(header);
    let mut file_key = zeroize::Zeroizing::new([0u8; KEY_LEN]);
    Hkdf::<Sha256>::new(Some(salt), key)
        .expand(&info, file_key.as_mut())
        .map_err(|_| CryptoError::InvalidKey)?;
    Aes256Gcm::new_from_slice(file_key.as_ref()).map_err(|_| CryptoError::InvalidKey)
}

fn stream_v2_nonce(index: u32, is_final: bool) -> [u8; NONCE_LEN] {
    let mut nonce = [0u8; NONCE_LEN];
    nonce[7..11].copy_from_slice(&index.to_be_bytes());
    nonce[11] = is_final as u8;
    nonce
}

fn stream_v2_aad(header: &[u8; STREAM_V2_HEADER_LEN], index: u32, is_final: bool) -> [u8; STREAM_V2_HEADER_LEN + 5] {
    let mut aad = [0u8; STREAM_V2_HEADER_LEN + 5];
    aad[..STREAM_V2_HEADER_LEN].copy_from_slice(header);
    aad[STREAM_V2_HEADER_LEN..STREAM_V2_HEADER_LEN + 4].copy_from_slice(&index.to_be_bytes());
    aad[STREAM_V2_HEADER_LEN + 4] = is_final as u8;
    aad
}

/// Fill `buf` from `r`, stopping early only at end of file. Returns the bytes read.
fn read_full(r: &mut impl Read, buf: &mut [u8]) -> Result<usize, CryptoError> {
    let mut filled = 0;
    while filled < buf.len() {
        match r.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(io_err(e)),
        }
    }
    Ok(filled)
}

/// Temp file in the destination directory that replaces `dst` only on `commit`.
/// Dropping it without committing deletes the temp file.
struct AtomicOutput {
    tmp: PathBuf,
    dst: PathBuf,
    file: Option<File>,
}

impl AtomicOutput {
    fn create(dst: &Path) -> Result<Self, CryptoError> {
        let name = dst
            .file_name()
            .ok_or_else(|| CryptoError::Io("Output path has no file name".into()))?
            .to_string_lossy()
            .into_owned();
        let tmp = dst.with_file_name(format!(".{name}.{}.cbtmp", uuid::Uuid::new_v4().simple()));
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(io_err)?;
        Ok(Self {
            tmp,
            dst: dst.to_path_buf(),
            file: Some(file),
        })
    }

    fn write_all(&mut self, bytes: &[u8]) -> Result<(), CryptoError> {
        self.file
            .as_mut()
            .expect("output open")
            .write_all(bytes)
            .map_err(io_err)
    }

    fn commit(&mut self) -> Result<(), CryptoError> {
        let file = self.file.take().expect("output open");
        file.sync_all().map_err(io_err)?;
        drop(file);
        std::fs::rename(&self.tmp, &self.dst).map_err(io_err)?;
        #[cfg(unix)]
        if let Some(dir) = self.dst.parent().filter(|p| !p.as_os_str().is_empty()) {
            if let Ok(d) = File::open(dir) {
                let _ = d.sync_all();
            }
        }
        Ok(())
    }
}

impl Drop for AtomicOutput {
    fn drop(&mut self) {
        self.file.take();
        let _ = std::fs::remove_file(&self.tmp);
    }
}

/// Compute SHA-256 checksum of raw bytes
pub fn compute_sha256(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

/// Compute formatted fingerprint for key material
pub fn compute_key_fingerprint(key: &[u8]) -> String {
    let hash = compute_sha256(key);
    let chunks: Vec<&str> = hash
        .as_bytes()
        .chunks(2)
        .map(|c| std::str::from_utf8(c).unwrap_or("00"))
        .take(8)
        .collect();
    chunks.join(":")
}

/// Encrypt with a caller-supplied salt and nonce (deterministic; for interop tests).
pub fn encrypt_bytes_with(
    data: &[u8],
    passphrase: &str,
    salt: &[u8; SALT_LEN],
    nonce_bytes: &[u8; NONCE_LEN],
) -> Result<EncryptedAsset, CryptoError> {
    validate_passphrase(passphrase)?;
    let key = derive_key(passphrase, salt);
    encrypt_with_key_nonce(data, &key, salt, nonce_bytes).map_err(|e| match e {
        CryptoError::InvalidKey => CryptoError::EncryptionFailure,
        other => other,
    })
}

/// Encrypt plaintext with AES-256-GCM and return structured payload
pub fn encrypt_bytes(data: &[u8], passphrase: &str) -> Result<EncryptedAsset, CryptoError> {
    validate_passphrase(passphrase)?;
    let mut rng = rand::thread_rng();
    let mut salt = [0u8; SALT_LEN];
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rng.fill_bytes(&mut salt);
    rng.fill_bytes(&mut nonce_bytes);
    encrypt_bytes_with(data, passphrase, &salt, &nonce_bytes)
}

/// Decrypt AES-256-GCM ciphertext
pub fn decrypt_bytes(encrypted: &EncryptedAsset, passphrase: &str) -> Result<Vec<u8>, CryptoError> {
    let salt = hex::decode(&encrypted.salt)?;
    let nonce_bytes = hex::decode(&encrypted.nonce)?;
    let ciphertext = hex::decode(&encrypted.ciphertext)?;

    if nonce_bytes.len() != NONCE_LEN {
        return Err(CryptoError::InvalidNonce);
    }

    let key = derive_key(passphrase, &salt);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| CryptoError::DecryptionFailure)?;
    let nonce = Nonce::from_slice(&nonce_bytes);

    cipher
        .decrypt(nonce, ciphertext.as_ref())
        .map_err(|_| CryptoError::DecryptionFailure)
}

#[cfg(test)]
mod tests {
    use super::*;

    const PASS: &str = "correct horse battery";

    #[test]
    fn round_trip() {
        let enc = encrypt_bytes(b"hello vault", PASS).unwrap();
        assert_ne!(enc.ciphertext, hex::encode(b"hello vault"));
        assert_eq!(decrypt_bytes(&enc, PASS).unwrap(), b"hello vault");
    }

    #[test]
    fn stream_file_round_trip() {
        let dir = std::env::temp_dir().join(format!("cb-stream-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("plain.bin");
        let enc_path = dir.join("plain.cbenc");
        let out = dir.join("out.bin");
        let mut data = vec![0u8; STREAM_CHUNK_SIZE + 100];
        rand::thread_rng().fill_bytes(&mut data);
        std::fs::write(&src, &data).unwrap();
        let key = [7u8; KEY_LEN];
        let meta = encrypt_file_stream(&src, &enc_path, &key).unwrap();
        assert_eq!(meta.chunk_count, 2);
        assert_eq!(&std::fs::read(&enc_path).unwrap()[..8], STREAM_MAGIC_V2);
        let (size, hash) = decrypt_file_stream(&enc_path, &out, &key).unwrap();
        assert_eq!(size, data.len() as u64);
        assert_eq!(hash, meta.sha256_checksum);
        assert_eq!(std::fs::read(&out).unwrap(), data);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wrong_passphrase_fails() {
        let enc = encrypt_bytes(b"secret", PASS).unwrap();
        assert!(decrypt_bytes(&enc, "another passphrase").is_err());
    }

    #[test]
    fn tamper_fails() {
        let mut enc = encrypt_bytes(b"secret", PASS).unwrap();
        let mut bytes = hex::decode(&enc.ciphertext).unwrap();
        bytes[0] ^= 0x01;
        enc.ciphertext = hex::encode(bytes);
        assert!(decrypt_bytes(&enc, PASS).is_err());
    }

    #[test]
    fn bad_nonce_length_does_not_panic() {
        let mut enc = encrypt_bytes(b"secret", PASS).unwrap();
        enc.nonce = "00".into();
        assert!(matches!(decrypt_bytes(&enc, PASS), Err(CryptoError::InvalidNonce)));
    }

    #[test]
    fn short_passphrase_rejected() {
        assert!(encrypt_bytes(b"x", "short").is_err());
        assert!(create_verifier("short").is_err());
    }

    #[test]
    fn verifier_works() {
        let v = create_verifier(PASS).unwrap();
        assert!(verify_passphrase(&v, PASS));
        assert!(!verify_passphrase(&v, "wrong passphrase"));
    }

    #[test]
    fn verifier_survives_json_round_trip() {
        let v = create_verifier(PASS).unwrap();
        let json = serde_json::to_string(&v).unwrap();
        let back: PassphraseVerifier = serde_json::from_str(&json).unwrap();
        assert!(verify_passphrase(&back, PASS));
        assert!(!verify_passphrase(&back, "wrong passphrase"));
        assert!(!json.contains(PASS));
    }

    #[test]
    fn malformed_verifier_json_is_rejected() {
        let bad = r#"{"iterations":600000,"salt":"00","hash":"00"}"#;
        assert!(serde_json::from_str::<PassphraseVerifier>(bad).is_err());
    }

    #[test]
    fn nonces_and_salts_are_unique() {
        let a = encrypt_bytes(b"same", PASS).unwrap();
        let b = encrypt_bytes(b"same", PASS).unwrap();
        assert_ne!(a.nonce, b.nonce);
        assert_ne!(a.salt, b.salt);
        assert_ne!(a.ciphertext, b.ciphertext);
    }

    #[test]
    fn session_key_round_trip() {
        let verifier = create_verifier(PASS).unwrap();
        let key = derive_session_key(PASS, verifier.salt(), verifier.iterations());
        let enc = encrypt_with_key(b"session payload", &key).unwrap();
        assert_eq!(decrypt_with_key(&enc, &key).unwrap(), b"session payload");
    }

    #[test]
    fn session_key_differs_from_verifier_hash() {
        let verifier = create_verifier(PASS).unwrap();
        let session = derive_session_key(PASS, verifier.salt(), verifier.iterations());
        assert_ne!(&session, verifier.hash());
    }

    #[test]
    fn wrong_session_key_fails() {
        let verifier = create_verifier(PASS).unwrap();
        let key = derive_session_key(PASS, verifier.salt(), verifier.iterations());
        let enc = encrypt_with_key(b"secret", &key).unwrap();
        let other = derive_session_key("another passphrase", verifier.salt(), verifier.iterations());
        assert!(decrypt_with_key(&enc, &other).is_err());
    }

    #[test]
    fn session_payload_too_large_rejected() {
        let key = [7u8; KEY_LEN];
        let huge = vec![0u8; MAX_SESSION_BYTES + 1];
        assert!(matches!(
            encrypt_with_key(&huge, &key),
            Err(CryptoError::PayloadTooLarge)
        ));
    }

    /// Fixed salt/nonce vectors shared with `scripts/cross-crypto-roundtrip.mts`.
    fn interop_salt() -> [u8; SALT_LEN] {
        let mut salt = [0u8; SALT_LEN];
        for (i, b) in salt.iter_mut().enumerate() {
            *b = (i as u8).wrapping_add(1);
        }
        salt
    }

    fn interop_nonce() -> [u8; NONCE_LEN] {
        let mut nonce = [0u8; NONCE_LEN];
        for (i, b) in nonce.iter_mut().enumerate() {
            *b = (0xA0u8).wrapping_add(i as u8);
        }
        nonce
    }

    #[test]
    fn deterministic_passphrase_encrypt_is_stable() {
        let salt = interop_salt();
        let nonce = interop_nonce();
        let a = encrypt_bytes_with(b"cross-crypto hello", PASS, &salt, &nonce).unwrap();
        let b = encrypt_bytes_with(b"cross-crypto hello", PASS, &salt, &nonce).unwrap();
        assert_eq!(a.ciphertext, b.ciphertext);
        assert_eq!(a.key_fingerprint, b.key_fingerprint);
        assert_eq!(a.sha256_checksum, b.sha256_checksum);
    }

    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct InteropFixture {
        passphrase: String,
        plaintext: String,
        salt_hex: String,
        nonce_hex: String,
        passphrase_encrypt: EncryptedAsset,
        session_encrypt: EncryptedAsset,
        session_key_fingerprint: String,
        verifier: InteropVerifier,
    }

    #[derive(serde::Deserialize)]
    struct InteropVerifier {
        iterations: u32,
        salt: String,
        hash: String,
    }

    fn load_interop_fixture() -> InteropFixture {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/crypto-interop.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("missing interop fixture at {}: {e}", path.display()));
        serde_json::from_str(&text).expect("invalid interop fixture JSON")
    }

    #[test]
    fn rust_matches_committed_interop_fixture() {
        let fixture = load_interop_fixture();
        assert_eq!(fixture.passphrase, PASS);
        assert_eq!(fixture.plaintext, "cross-crypto hello");

        let salt: [u8; SALT_LEN] = hex::decode(&fixture.salt_hex).unwrap().try_into().unwrap();
        let nonce: [u8; NONCE_LEN] = hex::decode(&fixture.nonce_hex).unwrap().try_into().unwrap();
        let plain = fixture.plaintext.as_bytes();

        let pass_enc = encrypt_bytes_with(plain, PASS, &salt, &nonce).unwrap();
        assert_eq!(pass_enc.ciphertext, fixture.passphrase_encrypt.ciphertext);
        assert_eq!(pass_enc.key_fingerprint, fixture.passphrase_encrypt.key_fingerprint);
        assert_eq!(pass_enc.sha256_checksum, fixture.passphrase_encrypt.sha256_checksum);

        let session_key = derive_session_key(PASS, &salt, PBKDF2_ITERATIONS);
        assert_eq!(
            compute_key_fingerprint(&session_key),
            fixture.session_key_fingerprint
        );
        let sess_enc = encrypt_with_key_nonce(plain, &session_key, &salt, &nonce).unwrap();
        assert_eq!(sess_enc.ciphertext, fixture.session_encrypt.ciphertext);
    }

    #[test]
    fn rust_decrypts_interop_fixture_payloads() {
        // These ciphertexts are the shared wire format. The Node script proves Web Crypto
        // produces the same bytes; this test proves Rust can still decrypt them.
        let fixture = load_interop_fixture();
        let plain = fixture.plaintext.as_bytes();

        assert_eq!(
            decrypt_bytes(&fixture.passphrase_encrypt, &fixture.passphrase).unwrap(),
            plain
        );

        let salt: [u8; SALT_LEN] = hex::decode(&fixture.salt_hex).unwrap().try_into().unwrap();
        let session_key = derive_session_key(PASS, &salt, PBKDF2_ITERATIONS);
        assert_eq!(
            decrypt_with_key(&fixture.session_encrypt, &session_key).unwrap(),
            plain
        );

        let verifier = PassphraseVerifier {
            iterations: fixture.verifier.iterations,
            salt: hex::decode(&fixture.verifier.salt).unwrap().try_into().unwrap(),
            hash: hex::decode(&fixture.verifier.hash).unwrap().try_into().unwrap(),
        };
        assert!(verify_passphrase(&verifier, PASS));
        assert!(!verify_passphrase(&verifier, "wrong passphrase"));
    }

    #[test]
    fn emit_interop_vectors_json() {
        // Regenerates fixture JSON for scripts/cross-crypto-roundtrip.mts.
        // Run: cargo test crypto::tests::emit_interop_vectors_json -- --nocapture
        let salt = interop_salt();
        let nonce = interop_nonce();
        let plain = b"cross-crypto hello";
        let passphrase_asset = encrypt_bytes_with(plain, PASS, &salt, &nonce).unwrap();

        let session_key = derive_session_key(PASS, &salt, PBKDF2_ITERATIONS);
        let session_asset = encrypt_with_key_nonce(plain, &session_key, &salt, &nonce).unwrap();

        let mut domain_salt = b"aethercloud-vault-verifier".to_vec();
        domain_salt.extend_from_slice(&salt);
        let verifier_hash = derive_key_with(PASS, &domain_salt, PBKDF2_ITERATIONS);

        let doc = serde_json::json!({
            "passphrase": PASS,
            "plaintext": "cross-crypto hello",
            "plaintextHex": hex::encode(plain),
            "saltHex": hex::encode(salt),
            "nonceHex": hex::encode(nonce),
            "pbkdf2Iterations": PBKDF2_ITERATIONS,
            "passphraseEncrypt": passphrase_asset,
            "sessionEncrypt": session_asset,
            "sessionKeyFingerprint": compute_key_fingerprint(&session_key),
            "verifier": {
                "iterations": PBKDF2_ITERATIONS,
                "salt": hex::encode(salt),
                "hash": hex::encode(verifier_hash),
            },
        });
        println!("{}", serde_json::to_string_pretty(&doc).unwrap());
    }

    #[test]
    fn emit_stream_format_fixture_json() {
        // Regenerates tests/fixtures/stream-format.json (also read by scripts/cross-crypto-roundtrip.mts).
        // Run: cargo test crypto::tests::emit_stream_format_fixture_json -- --nocapture
        let fx = StreamFixture::new();
        let dir = TempDir::new();
        let v2_plain = fx.plain.clone();
        let src = dir.path("plain.bin");
        std::fs::write(&src, &v2_plain).unwrap();
        let enc = dir.path("v2.cbenc");
        encrypt_file_stream_with(&src, &enc, &fx.key, &fx.salt, STREAM_FIXTURE_CHUNK).unwrap();
        let doc = serde_json::json!({
            "keyHex": hex::encode(fx.key),
            "plaintextHex": hex::encode(&v2_plain),
            "v2": {
                "saltHex": hex::encode(fx.salt),
                "chunkSize": STREAM_FIXTURE_CHUNK,
                "fileHex": hex::encode(std::fs::read(&enc).unwrap()),
            },
            "v1": {
                "fileHex": hex::encode(encrypt_stream_v1_for_test(&v2_plain, &fx.key, &fx.salt, STREAM_FIXTURE_CHUNK)),
            },
        });
        println!("{}", serde_json::to_string_pretty(&doc).unwrap());
    }

    const STREAM_FIXTURE_CHUNK: usize = 16;

    struct StreamFixture {
        key: [u8; KEY_LEN],
        salt: [u8; SALT_LEN],
        plain: Vec<u8>,
    }

    impl StreamFixture {
        fn new() -> Self {
            Self {
                key: std::array::from_fn(|i| i as u8),
                salt: std::array::from_fn(|i| 0x40 + i as u8),
                plain: (0..40u8).collect(),
            }
        }
    }

    /// Scratch directory that is removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("cb-stream-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self, name: &str) -> PathBuf {
            self.0.join(name)
        }
        fn entries(&self) -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(&self.0)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .collect();
            names.sort();
            names
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// The CBSTRM01 writer as it shipped, with fixed nonces so output is reproducible.
    fn encrypt_stream_v1_for_test(
        plain: &[u8],
        key: &[u8; KEY_LEN],
        salt: &[u8; SALT_LEN],
        chunk: usize,
    ) -> Vec<u8> {
        let cipher = Aes256Gcm::new_from_slice(key).unwrap();
        let chunks: Vec<&[u8]> = plain.chunks(chunk).collect();
        let mut out = Vec::new();
        out.extend_from_slice(STREAM_MAGIC_V1);
        out.extend_from_slice(salt);
        out.extend_from_slice(&(chunks.len() as u32).to_le_bytes());
        for (i, c) in chunks.iter().enumerate() {
            let nonce = [0xb0 + i as u8; NONCE_LEN];
            let ct = cipher.encrypt(Nonce::from_slice(&nonce), *c).unwrap();
            out.extend_from_slice(&nonce);
            out.extend_from_slice(&(ct.len() as u32).to_le_bytes());
            out.extend_from_slice(&ct);
        }
        out
    }

    fn load_stream_fixture() -> serde_json::Value {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/stream-format.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("missing stream fixture at {}: {e}", path.display()));
        serde_json::from_str(&text).expect("invalid stream fixture JSON")
    }

    fn fixture_bytes(doc: &serde_json::Value, path: &[&str]) -> Vec<u8> {
        let mut v = doc;
        for k in path {
            v = &v[*k];
        }
        hex::decode(v.as_str().unwrap()).unwrap()
    }

    #[test]
    fn stream_v2_matches_committed_fixture() {
        let fx = StreamFixture::new();
        let doc = load_stream_fixture();
        assert_eq!(fixture_bytes(&doc, &["keyHex"]), fx.key);
        assert_eq!(fixture_bytes(&doc, &["plaintextHex"]), fx.plain);
        let committed = fixture_bytes(&doc, &["v2", "fileHex"]);
        assert_eq!(&committed[..8], STREAM_MAGIC_V2);

        let dir = TempDir::new();
        let src = dir.path("plain.bin");
        std::fs::write(&src, &fx.plain).unwrap();
        let enc = dir.path("v2.cbenc");
        encrypt_file_stream_with(&src, &enc, &fx.key, &fx.salt, STREAM_FIXTURE_CHUNK).unwrap();
        assert_eq!(std::fs::read(&enc).unwrap(), committed, "CBSTRM02 byte layout changed");

        let committed_path = dir.path("committed.cbenc");
        std::fs::write(&committed_path, &committed).unwrap();
        let out = dir.path("out.bin");
        let (size, _) = decrypt_file_stream(&committed_path, &out, &fx.key).unwrap();
        assert_eq!(size, fx.plain.len() as u64);
        assert_eq!(std::fs::read(&out).unwrap(), fx.plain);
    }

    #[test]
    fn stream_v1_files_still_decrypt() {
        let fx = StreamFixture::new();
        let doc = load_stream_fixture();
        let committed = fixture_bytes(&doc, &["v1", "fileHex"]);
        assert_eq!(&committed[..8], STREAM_MAGIC_V1);
        assert_eq!(
            committed,
            encrypt_stream_v1_for_test(&fx.plain, &fx.key, &fx.salt, STREAM_FIXTURE_CHUNK)
        );

        let dir = TempDir::new();
        let enc = dir.path("legacy.cbenc");
        std::fs::write(&enc, &committed).unwrap();
        let out = dir.path("out.bin");
        let (size, hash) = decrypt_file_stream(&enc, &out, &fx.key).unwrap();
        assert_eq!(size, fx.plain.len() as u64);
        assert_eq!(hash, hex::encode(Sha256::digest(&fx.plain)));
        assert_eq!(std::fs::read(&out).unwrap(), fx.plain);

        let bad_key = [9u8; KEY_LEN];
        assert!(decrypt_file_stream(&enc, &dir.path("bad.bin"), &bad_key).is_err());
        assert!(!dir.path("bad.bin").exists());
    }

    #[test]
    fn stream_v2_round_trips_edge_sizes() {
        let key = [3u8; KEY_LEN];
        let chunk = 64usize;
        for len in [0usize, 1, 63, 64, 65, 128, 129, 200] {
            let dir = TempDir::new();
            let src = dir.path("p.bin");
            let mut data = vec![0u8; len];
            rand::thread_rng().fill_bytes(&mut data);
            std::fs::write(&src, &data).unwrap();
            let enc = dir.path("p.cbenc");
            let meta = encrypt_file_stream_with(&src, &enc, &key, &[1u8; SALT_LEN], chunk).unwrap();
            assert_eq!(meta.chunk_count as usize, len.div_ceil(chunk).max(1), "len {len}");
            assert_eq!(meta.size_bytes, len as u64);
            let out = dir.path("p.out");
            let (size, hash) = decrypt_file_stream(&enc, &out, &key).unwrap();
            assert_eq!(size, len as u64, "len {len}");
            assert_eq!(hash, meta.sha256_checksum);
            assert_eq!(std::fs::read(&out).unwrap(), data, "len {len}");
            assert_eq!(dir.entries(), ["p.bin", "p.cbenc", "p.out"], "no temp files left");
        }
    }

    const TAMPER_CHUNK: usize = 64;
    const TAMPER_CT: usize = TAMPER_CHUNK + 16;
    const HDR: usize = STREAM_V2_HEADER_LEN;

    /// Encrypts 4 full chunks plus a 10-byte tail (5 chunks) and returns (dir, key, ciphertext bytes).
    fn tamper_setup() -> (TempDir, [u8; KEY_LEN], Vec<u8>) {
        let dir = TempDir::new();
        let key = [5u8; KEY_LEN];
        let mut data = vec![0u8; TAMPER_CHUNK * 4 + 10];
        rand::thread_rng().fill_bytes(&mut data);
        let src = dir.path("p.bin");
        std::fs::write(&src, &data).unwrap();
        let enc = dir.path("p.cbenc");
        let meta = encrypt_file_stream_with(&src, &enc, &key, &[2u8; SALT_LEN], TAMPER_CHUNK).unwrap();
        assert_eq!(meta.chunk_count, 5);
        let bytes = std::fs::read(&enc).unwrap();
        assert_eq!(bytes.len(), HDR + 4 * TAMPER_CT + 10 + 16);
        (dir, key, bytes)
    }

    fn chunk_range(i: usize) -> std::ops::Range<usize> {
        let start = HDR + i * TAMPER_CT;
        start..(start + TAMPER_CT).min(HDR + 4 * TAMPER_CT + 26)
    }

    /// Decrypting `tampered` must fail, leave nothing at the destination and no temp files.
    fn assert_rejected(dir: &TempDir, key: &[u8; KEY_LEN], tampered: &[u8], label: &str) {
        let enc = dir.path("t.cbenc");
        std::fs::write(&enc, tampered).unwrap();
        let out = dir.path("t.out");
        let err = decrypt_file_stream(&enc, &out, key);
        assert!(err.is_err(), "{label}: tampered stream was accepted");
        assert!(!out.exists(), "{label}: plaintext left at destination");
        assert!(
            dir.entries().iter().all(|n| !n.ends_with(".cbtmp")),
            "{label}: temp file left behind: {:?}",
            dir.entries()
        );
    }

    #[test]
    fn stream_v2_rejects_truncation() {
        let (dir, key, good) = tamper_setup();
        assert_rejected(&dir, &key, &good[..chunk_range(4).start], "last chunk dropped");
        assert_rejected(&dir, &key, &good[..chunk_range(2).start], "tail chunks dropped");
        assert_rejected(&dir, &key, &good[..chunk_range(1).start], "all but first chunk dropped");
        assert_rejected(&dir, &key, &good[..good.len() - 1], "final tag cut short");
        assert_rejected(&dir, &key, &good[..chunk_range(2).start + 30], "cut mid chunk");
        assert_rejected(&dir, &key, &good[..HDR], "header only");
        assert_rejected(&dir, &key, &good[..HDR - 1], "header cut short");
        assert_rejected(&dir, &key, &good[..4], "magic cut short");
        assert_rejected(&dir, &key, &[], "empty file");
    }

    #[test]
    fn stream_v2_rejects_extension() {
        let (dir, key, good) = tamper_setup();
        let mut v = good.clone();
        v.push(0);
        assert_rejected(&dir, &key, &v, "trailing byte");
        let mut v = good.clone();
        v.extend_from_slice(&good[chunk_range(1)]);
        assert_rejected(&dir, &key, &v, "chunk appended");
        let mut v = good.clone();
        v.extend_from_slice(&good[chunk_range(4)]);
        assert_rejected(&dir, &key, &v, "final chunk repeated");
    }

    #[test]
    fn stream_v2_rejects_reorder_duplicate_and_swap() {
        let (dir, key, good) = tamper_setup();
        let splice = |a: usize, b: usize| {
            let mut v = good.clone();
            v[chunk_range(a)].copy_from_slice(&good[chunk_range(b)]);
            v
        };
        assert_rejected(&dir, &key, &splice(1, 2), "chunk 1 replaced by chunk 2");
        assert_rejected(&dir, &key, &splice(2, 1), "chunk 2 replaced by chunk 1 (duplicate)");
        let mut swapped = splice(1, 2);
        swapped[chunk_range(2)].copy_from_slice(&good[chunk_range(1)]);
        assert_rejected(&dir, &key, &swapped, "chunks 1 and 2 swapped");

        let mut moved = good[..chunk_range(1).start].to_vec();
        moved.extend_from_slice(&good[chunk_range(2)]);
        moved.extend_from_slice(&good[chunk_range(1)]);
        moved.extend_from_slice(&good[chunk_range(3)]);
        moved.extend_from_slice(&good[chunk_range(4)]);
        assert_rejected(&dir, &key, &moved, "chunks reordered");

        let mut dup = good[..chunk_range(2).start].to_vec();
        dup.extend_from_slice(&good[chunk_range(1)]);
        dup.extend_from_slice(&good[chunk_range(2)]);
        dup.extend_from_slice(&good[chunk_range(3)]);
        dup.extend_from_slice(&good[chunk_range(4)]);
        assert_rejected(&dir, &key, &dup, "chunk inserted twice");
    }

    #[test]
    fn stream_v2_rejects_bit_flips() {
        let (dir, key, good) = tamper_setup();
        for (label, pos) in [
            ("magic", 3usize),
            ("salt", 8),
            ("chunk size", HDR - 1),
            ("first chunk ciphertext", chunk_range(0).start),
            ("middle chunk ciphertext", chunk_range(2).start + 20),
            ("middle chunk tag", chunk_range(2).end - 1),
            ("final chunk ciphertext", chunk_range(4).start),
            ("final chunk tag", good.len() - 1),
        ] {
            let mut v = good.clone();
            v[pos] ^= 0x01;
            assert_rejected(&dir, &key, &v, label);
        }
    }

    #[test]
    fn stream_v2_rejects_hostile_chunk_size() {
        let (dir, key, good) = tamper_setup();
        for size in [0u32, u32::MAX, (STREAM_V2_MAX_CHUNK_SIZE + 1) as u32] {
            let mut v = good.clone();
            v[HDR - 4..HDR].copy_from_slice(&size.to_be_bytes());
            assert_rejected(&dir, &key, &v, &format!("chunk size {size}"));
        }
    }

    #[test]
    fn stream_v2_rejects_wrong_key() {
        let (dir, _key, good) = tamper_setup();
        assert_rejected(&dir, &[6u8; KEY_LEN], &good, "wrong key");
    }

    #[test]
    fn failed_decrypt_keeps_existing_destination() {
        let (dir, key, mut bad) = tamper_setup();
        let last = bad.len() - 1;
        bad[last] ^= 1;
        let enc = dir.path("t.cbenc");
        std::fs::write(&enc, &bad).unwrap();
        let out = dir.path("existing.txt");
        std::fs::write(&out, b"keep me").unwrap();
        assert!(decrypt_file_stream(&enc, &out, &key).is_err());
        assert_eq!(std::fs::read(&out).unwrap(), b"keep me");
        assert!(dir.entries().iter().all(|n| !n.ends_with(".cbtmp")));
    }

    #[test]
    fn failed_v1_decrypt_leaves_no_partial_plaintext() {
        let fx = StreamFixture::new();
        let mut v1 = encrypt_stream_v1_for_test(&fx.plain, &fx.key, &fx.salt, STREAM_FIXTURE_CHUNK);
        let last = v1.len() - 1;
        v1[last] ^= 1;
        let dir = TempDir::new();
        let enc = dir.path("legacy.cbenc");
        std::fs::write(&enc, &v1).unwrap();
        let out = dir.path("out.bin");
        assert!(decrypt_file_stream(&enc, &out, &fx.key).is_err());
        assert_eq!(dir.entries(), ["legacy.cbenc"]);
    }

    #[test]
    fn successful_stream_ops_replace_destination_atomically_without_temp_files() {
        let dir = TempDir::new();
        let key = [8u8; KEY_LEN];
        let src = dir.path("a.txt");
        std::fs::write(&src, b"fresh").unwrap();
        let enc = dir.path("a.cbenc");
        std::fs::write(&enc, b"stale ciphertext").unwrap();
        encrypt_file_stream(&src, &enc, &key).unwrap();
        assert_eq!(&std::fs::read(&enc).unwrap()[..8], STREAM_MAGIC_V2);
        let out = dir.path("a.out");
        std::fs::write(&out, b"stale plaintext").unwrap();
        decrypt_file_stream(&enc, &out, &key).unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), b"fresh");
        assert_eq!(dir.entries(), ["a.cbenc", "a.out", "a.txt"]);
    }

    #[test]
    fn failed_encrypt_leaves_no_output() {
        let dir = TempDir::new();
        let key = [8u8; KEY_LEN];
        let enc = dir.path("x.cbenc");
        assert!(encrypt_file_stream(&dir.path("missing.bin"), &enc, &key).is_err());
        assert!(dir.entries().is_empty());

        // Reading a directory fails after the temp output was created.
        #[cfg(unix)]
        {
            let sub = dir.path("subdir");
            std::fs::create_dir(&sub).unwrap();
            std::fs::write(&enc, b"existing").unwrap();
            assert!(encrypt_file_stream(&sub, &enc, &key).is_err());
            assert_eq!(std::fs::read(&enc).unwrap(), b"existing");
            assert_eq!(dir.entries(), ["subdir", "x.cbenc"]);
        }
    }

    #[test]
    fn encrypt_reports_progress_up_to_the_full_size() {
        let dir = TempDir::new();
        let key = [8u8; KEY_LEN];
        let src = dir.path("big.bin");
        std::fs::write(&src, vec![7u8; 5000]).unwrap();
        let mut seen: Vec<(u64, u64)> = Vec::new();
        let result = encrypt_stream_inner(&src, &dir.path("big.cbenc"), &key, &[1u8; SALT_LEN], 1024, &mut |done, total| {
            seen.push((done, total));
            true
        })
        .unwrap();
        assert_eq!(result.size_bytes, 5000);
        assert_eq!(seen.len(), 5);
        assert!(seen.windows(2).all(|w| w[0].0 < w[1].0), "progress only moves forward: {seen:?}");
        assert_eq!(seen.last(), Some(&(5000, 5000)));
    }

    #[test]
    fn a_cancelled_encrypt_removes_its_temp_file_and_keeps_an_existing_target() {
        let dir = TempDir::new();
        let key = [8u8; KEY_LEN];
        let src = dir.path("big.bin");
        let dst = dir.path("big.cbenc");
        std::fs::write(&src, vec![7u8; 5000]).unwrap();
        std::fs::write(&dst, b"previous").unwrap();
        let mut calls = 0;
        let result = encrypt_stream_inner(&src, &dst, &key, &[1u8; SALT_LEN], 1024, &mut |_, _| {
            calls += 1;
            calls < 2
        });
        assert!(matches!(result, Err(CryptoError::Cancelled)));
        assert_eq!(std::fs::read(&dst).unwrap(), b"previous");
        assert_eq!(dir.entries(), ["big.bin", "big.cbenc"]);
    }
}
