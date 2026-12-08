//! Native self-updater for `nako-desktop-rune`.
//!
//! Fetches the channel manifest (`latest.json`), downloads the platform zip,
//! verifies its minisign signature against the baked-in updater public key,
//! stages the extracted binary beside the running executable, and swaps +
//! relaunches atomically when the user confirms.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use flate2::read::DeflateDecoder;
use minisign_verify::{PublicKey, Signature};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

/// Baked-in minisign public key (`portal/desktop/pubkey.txt`, key ID `557C0343ABD6C900`).
const DEFAULT_PUBKEY_B64: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDU1N0MwMzQzQUJENkM5MDAKUldRQXlkYXJRd044VmRKRFFxQk5teUpjL1VjMXlzTE9XM095c1ZQa1Q3bjNUR3loVUVjL21MT0oK";

const CANARY_MANIFEST_URL: &str =
    "https://github.com/QuillDev/nako/releases/download/desktop-rune-canary/latest.json";
const STABLE_MANIFEST_URL: &str =
    "https://github.com/QuillDev/nako/releases/download/desktop-rune-latest/latest.json";

/// Hard upper bound for a downloaded archive or extracted binary (256 MiB).
const MAX_ARCHIVE_BYTES: usize = 256 * 1024 * 1024;

/// Running app version stamped at build time (`NAKO_DESKTOP_VERSION`), falling
/// back to `Cargo.toml`'s package version for local dev builds.
pub fn current_version() -> &'static str {
    option_env!("NAKO_DESKTOP_VERSION").unwrap_or(env!("CARGO_PKG_VERSION"))
}

/// Platform key in `latest.json` for this build target.
pub fn current_platform() -> Option<&'static str> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some("windows-x64")
    }
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    {
        Some("linux-x64")
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        Some("macos-arm64")
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        Some("macos-x64")
    }
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "macos", target_arch = "aarch64"),
        all(target_os = "macos", target_arch = "x86_64"),
    )))]
    {
        None
    }
}

/// Expected binary filename inside the platform zip archive.
pub fn binary_filename() -> &'static str {
    if cfg!(target_os = "windows") {
        "nako-desktop-rune.exe"
    } else {
        "nako-desktop-rune"
    }
}

pub fn auto_update_disabled() -> bool {
    matches!(
        std::env::var("NAKO_DESKTOP_NO_AUTO_UPDATE").as_deref(),
        Ok("1" | "true" | "TRUE")
    )
}

pub fn manifest_url() -> String {
    if let Ok(url) = std::env::var("NAKO_DESKTOP_UPDATE_URL")
        && !url.trim().is_empty()
    {
        return url;
    }
    if current_version().contains('-') {
        CANARY_MANIFEST_URL.to_owned()
    } else {
        STABLE_MANIFEST_URL.to_owned()
    }
}

fn active_pubkey() -> String {
    if let Ok(key) = std::env::var("NAKO_DESKTOP_UPDATE_PUBKEY")
        && !key.trim().is_empty()
    {
        return key;
    }
    DEFAULT_PUBKEY_B64.to_owned()
}

#[derive(Debug, Deserialize)]
pub struct ReleaseManifest {
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default)]
    pub platforms: HashMap<String, PlatformAsset>,
}

#[derive(Debug, Deserialize)]
pub struct PlatformAsset {
    #[serde(default)]
    pub version: Option<String>,
    pub url: String,
    pub signature: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub size: Option<u64>,
    #[serde(default)]
    pub notes: Option<String>,
}

#[derive(Debug, Clone)]
pub enum CheckOutcome {
    UpToDate,
    Ready {
        version: String,
        notes: Option<String>,
        staged_path: PathBuf,
    },
}

#[derive(Debug, PartialEq, Eq)]
enum PreIdent<'a> {
    Num(u64),
    Str(&'a str),
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64, Vec<PreIdent<'_>>)> {
    let trimmed = raw
        .trim()
        .strip_prefix('v')
        .or_else(|| raw.trim().strip_prefix('V'))
        .unwrap_or(raw.trim());
    let without_build = trimmed.split('+').next().unwrap_or(trimmed);
    let (core, pre) = match without_build.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (without_build, None),
    };
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    let pre_idents = match pre {
        Some(p) if !p.is_empty() => p
            .split('.')
            .map(|id| match id.parse::<u64>() {
                Ok(n) => PreIdent::Num(n),
                Err(_) => PreIdent::Str(id),
            })
            .collect(),
        _ => Vec::new(),
    };
    Some((major, minor, patch, pre_idents))
}

/// SemVer 2.0 strict precedence check: `true` iff `candidate` is strictly newer than `current`.
pub fn is_newer(candidate: &str, current: &str) -> bool {
    let (Some((cmaj, cmin, cpat, cpre)), Some((maj, min, pat, pre))) =
        (parse_semver(candidate), parse_semver(current))
    else {
        return false;
    };
    match (cmaj, cmin, cpat).cmp(&(maj, min, pat)) {
        Ordering::Greater => return true,
        Ordering::Less => return false,
        Ordering::Equal => {}
    }
    match (cpre.is_empty(), pre.is_empty()) {
        (true, true) => false,
        (true, false) => true,  // stable > prerelease
        (false, true) => false, // prerelease < stable
        (false, false) => {
            for (a, b) in cpre.iter().zip(pre.iter()) {
                let ord = match (a, b) {
                    (PreIdent::Num(x), PreIdent::Num(y)) => x.cmp(y),
                    (PreIdent::Num(_), PreIdent::Str(_)) => Ordering::Less,
                    (PreIdent::Str(_), PreIdent::Num(_)) => Ordering::Greater,
                    (PreIdent::Str(x), PreIdent::Str(y)) => x.cmp(y),
                };
                if ord != Ordering::Equal {
                    return ord == Ordering::Greater;
                }
            }
            cpre.len() > pre.len()
        }
    }
}

fn decode_maybe_b64_text(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    if trimmed.starts_with("untrusted comment:") {
        return Ok(trimmed.to_owned());
    }
    let decoded = B64
        .decode(trimmed.as_bytes())
        .map_err(|e| format!("Invalid base64 encoding: {e}"))?;
    String::from_utf8(decoded).map_err(|e| format!("Invalid UTF-8 text: {e}"))
}

/// Verify a minisign signature (base64-wrapped or raw `.minisig` text) over `data`
/// against a minisign public key (base64-wrapped or raw `.pub` text). If the signed
/// trusted comment carries a `version:<v>` field, it must match `expected_version`.
pub fn verify_minisign_signature(
    data: &[u8],
    signature_raw: &str,
    pubkey_raw: &str,
    expected_version: Option<&str>,
) -> Result<(), String> {
    let pubkey_text = decode_maybe_b64_text(pubkey_raw)?;
    let sig_text = decode_maybe_b64_text(signature_raw)?;

    let pk = PublicKey::decode(&pubkey_text)
        .map_err(|e| format!("Invalid updater public key: {e}"))?;
    let sig = Signature::decode(&sig_text)
        .map_err(|e| format!("Invalid update signature: {e}"))?;
    pk.verify(data, &sig, false)
        .map_err(|e| format!("Update signature verification failed: {e}"))?;
    if let Some(expected) = expected_version
        && let Some(signed_ver) = sig
            .trusted_comment()
            .split('\t')
            .find_map(|part| part.strip_prefix("version:"))
        && signed_ver.trim() != expected.trim()
    {
        return Err(format!(
            "Signed version mismatch (manifest {expected}, signature {signed_ver})"
        ));
    }
    Ok(())
}

fn read_u16_le(buf: &[u8], off: usize) -> Option<u16> {
    let slice: [u8; 2] = buf.get(off..off + 2)?.try_into().ok()?;
    Some(u16::from_le_bytes(slice))
}

fn read_u32_le(buf: &[u8], off: usize) -> Option<u32> {
    let slice: [u8; 4] = buf.get(off..off + 4)?.try_into().ok()?;
    Some(u32::from_le_bytes(slice))
}

/// Extract a single binary entry from a standard ZIP archive using its Central Directory,
/// verifying both uncompressed length and CRC-32.
pub fn extract_zip_binary(zip: &[u8], expected_name: &str) -> Result<Vec<u8>, String> {
    if zip.len() < 22 {
        return Err("Update archive is too small to be a valid zip".into());
    }
    let search_start = zip.len().saturating_sub(22 + 65_535);
    let eocd_pos = (search_start..=zip.len() - 22)
        .rev()
        .find(|&pos| read_u32_le(zip, pos) == Some(0x0605_4b50))
        .ok_or_else(|| "Update zip is missing end-of-central-directory record".to_owned())?;

    let entry_count = read_u16_le(zip, eocd_pos + 10)
        .ok_or_else(|| "Truncated zip EOCD".to_owned())? as usize;
    let cd_size = read_u32_le(zip, eocd_pos + 12)
        .ok_or_else(|| "Truncated zip EOCD".to_owned())? as usize;
    let cd_offset = read_u32_le(zip, eocd_pos + 16)
        .ok_or_else(|| "Truncated zip EOCD".to_owned())? as usize;

    let cd_end = cd_offset
        .checked_add(cd_size)
        .ok_or_else(|| "Zip central directory overflow".to_owned())?;
    if cd_end > eocd_pos {
        return Err("Zip central directory extends past EOCD".into());
    }

    let mut pos = cd_offset;
    for _ in 0..entry_count {
        if pos + 46 > cd_end || read_u32_le(zip, pos) != Some(0x0201_4b50) {
            return Err("Corrupt zip central directory header".into());
        }
        let method = read_u16_le(zip, pos + 10).unwrap_or(u16::MAX);
        let expected_crc = read_u32_le(zip, pos + 16).unwrap_or(0);
        let comp_size = read_u32_le(zip, pos + 20).unwrap_or(0) as usize;
        let uncomp_size = read_u32_le(zip, pos + 24).unwrap_or(0) as usize;
        let name_len = read_u16_le(zip, pos + 28).unwrap_or(0) as usize;
        let extra_len = read_u16_le(zip, pos + 30).unwrap_or(0) as usize;
        let comment_len = read_u16_le(zip, pos + 32).unwrap_or(0) as usize;
        let local_offset = read_u32_le(zip, pos + 42).unwrap_or(0) as usize;

        let name_start = pos + 46;
        let name_end = name_start + name_len;
        let next_pos = name_end + extra_len + comment_len;
        if next_pos > cd_end {
            return Err("Truncated zip central directory entry".into());
        }
        let entry_name = std::str::from_utf8(&zip[name_start..name_end]).unwrap_or("");
        pos = next_pos;

        let base = entry_name.rsplit('/').next().unwrap_or(entry_name);
        if base != expected_name {
            continue;
        }
        if uncomp_size > MAX_ARCHIVE_BYTES {
            return Err("Update binary exceeds safety size limit".into());
        }
        if local_offset + 30 > zip.len()
            || read_u32_le(zip, local_offset) != Some(0x0403_4b50)
        {
            return Err("Corrupt zip local file header".into());
        }
        let l_name_len = read_u16_le(zip, local_offset + 26).unwrap_or(0) as usize;
        let l_extra_len = read_u16_le(zip, local_offset + 28).unwrap_or(0) as usize;
        let data_start = local_offset + 30 + l_name_len + l_extra_len;
        let data_end = data_start
            .checked_add(comp_size)
            .ok_or_else(|| "Zip entry offset overflow".to_owned())?;
        if data_end > zip.len() {
            return Err("Truncated zip entry payload".into());
        }
        let payload = &zip[data_start..data_end];
        let out = match method {
            0 => payload.to_vec(),
            8 => {
                let decoder = DeflateDecoder::new(payload);
                let mut out = Vec::with_capacity(uncomp_size.min(64 * 1024 * 1024));
                decoder
                    .take((MAX_ARCHIVE_BYTES as u64) + 1)
                    .read_to_end(&mut out)
                    .map_err(|e| format!("Failed to decompress update binary: {e}"))?;
                out
            }
            other => return Err(format!("Unsupported zip compression method: {other}")),
        };
        if out.len() != uncomp_size {
            return Err(format!(
                "Update binary size mismatch (expected {uncomp_size}, got {})",
                out.len()
            ));
        }
        let actual_crc = crc32fast::hash(&out);
        if actual_crc != expected_crc {
            return Err("Update binary CRC-32 mismatch".into());
        }
        return Ok(out);
    }

    Err(format!(
        "Update archive did not contain `{expected_name}`"
    ))
}

fn sanitize_version_for_filename(version: &str) -> String {
    version
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn old_binary_path(exe: &Path) -> PathBuf {
    let mut os = exe.as_os_str().to_os_string();
    os.push(".old");
    PathBuf::from(os)
}

fn check_dir_writable(dir: &Path) -> Result<(), String> {
    let probe = dir.join(format!(".nako-update-probe-{}", std::process::id()));
    fs::write(&probe, b"").map_err(|e| {
        format!(
            "Install folder `{}` isn't writable ({e}); move the app to a writable folder to auto-update",
            dir.display()
        )
    })?;
    let _ = fs::remove_file(&probe);
    Ok(())
}

/// Best-effort cleanup of `<exe>.old` left behind by a previous Windows swap and
/// any interrupted `.part` staging files.
pub fn cleanup_old_binary() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let old = old_binary_path(&exe);
    if old.exists() {
        for _ in 0..8 {
            if fs::remove_file(&old).is_ok() || !old.exists() {
                break;
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    if let Some(dir) = exe.parent()
        && let Ok(entries) = fs::read_dir(dir)
    {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let s = name.to_string_lossy();
            if s.starts_with(".nako-update-") && s.ends_with(".part") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

/// Check the release manifest, and if a newer signed build exists for this platform,
/// download, verify, and stage the extracted binary next to `target_exe`.
#[allow(clippy::too_many_arguments)]
pub async fn check_and_stage_for(
    client: &reqwest::Client,
    manifest_url: &str,
    pubkey: &str,
    platform: &str,
    current_ver: &str,
    target_exe: &Path,
    expected_bin_name: &str,
    already_staged: Option<(&str, &Path)>,
    on_downloading: impl FnOnce(String),
) -> Result<CheckOutcome, String> {
    let resp = client
        .get(manifest_url)
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .send()
        .await
        .map_err(|e| format!("Couldn't check for updates: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Update check returned HTTP {}", status.as_u16()));
    }
    let manifest: ReleaseManifest = resp
        .json()
        .await
        .map_err(|e| format!("Invalid update manifest: {e}"))?;

    let Some(asset) = manifest.platforms.get(platform) else {
        return Ok(CheckOutcome::UpToDate);
    };
    let candidate = asset
        .version
        .as_deref()
        .unwrap_or(manifest.version.as_str())
        .trim();
    if !is_newer(candidate, current_ver) {
        return Ok(CheckOutcome::UpToDate);
    }
    let notes = asset.notes.clone().or(manifest.notes);

    if let Some((staged_ver, staged_path)) = already_staged
        && staged_ver == candidate
        && staged_path.exists()
    {
        return Ok(CheckOutcome::Ready {
            version: candidate.to_owned(),
            notes,
            staged_path: staged_path.to_path_buf(),
        });
    }

    let exe_dir = target_exe
        .parent()
        .ok_or_else(|| "Couldn't locate install folder".to_owned())?;
    check_dir_writable(exe_dir)?;

    let safe_ver = sanitize_version_for_filename(candidate);
    let staged_path = exe_dir.join(format!(".nako-update-{safe_ver}.new"));

    on_downloading(candidate.to_owned());

    let dl = client
        .get(&asset.url)
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .send()
        .await
        .map_err(|e| format!("Couldn't download update: {e}"))?;
    if !dl.status().is_success() {
        return Err(format!(
            "Update download returned HTTP {}",
            dl.status().as_u16()
        ));
    }
    let zip_bytes = dl
        .bytes()
        .await
        .map_err(|e| format!("Failed reading update download: {e}"))?;
    if zip_bytes.len() > MAX_ARCHIVE_BYTES {
        return Err("Downloaded update exceeds safety size limit".into());
    }
    if let Some(expected_size) = asset.size
        && zip_bytes.len() as u64 != expected_size
    {
        return Err(format!(
            "Update download size mismatch (expected {expected_size}, got {})",
            zip_bytes.len()
        ));
    }
    if let Some(ref expected_sha) = asset.sha256 {
        let mut hasher = Sha256::new();
        hasher.update(&zip_bytes);
        let actual_sha = format!("{:x}", hasher.finalize());
        if !actual_sha.eq_ignore_ascii_case(expected_sha.trim()) {
            return Err("Update SHA-256 checksum mismatch".into());
        }
    }

    // Verify cryptographic signature BEFORE parsing or extracting the archive.
    verify_minisign_signature(&zip_bytes, &asset.signature, pubkey, Some(candidate))?;

    let binary = extract_zip_binary(&zip_bytes, expected_bin_name)?;

    let part_path = exe_dir.join(format!(".nako-update-{safe_ver}.part"));
    fs::write(&part_path, &binary)
        .map_err(|e| format!("Failed writing staged update: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&part_path, fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("Failed marking staged update executable: {e}"))?;
    }
    fs::rename(&part_path, &staged_path)
        .map_err(|e| format!("Failed finalizing staged update: {e}"))?;

    // Clean up any older staged `.new` files for superseded versions.
    if let Ok(entries) = fs::read_dir(exe_dir) {
        for entry in entries.flatten() {
            let p = entry.path();
            if p != staged_path
                && let Some(name) = p.file_name().and_then(|n| n.to_str())
                && name.starts_with(".nako-update-")
                && name.ends_with(".new")
            {
                let _ = fs::remove_file(&p);
            }
        }
    }

    Ok(CheckOutcome::Ready {
        version: candidate.to_owned(),
        notes,
        staged_path,
    })
}

/// Check for and stage an update for the currently running binary.
pub async fn check_and_stage(
    already_staged: Option<(&str, &Path)>,
    on_downloading: impl FnOnce(String),
) -> Result<CheckOutcome, String> {
    let Some(platform) = current_platform() else {
        return Ok(CheckOutcome::UpToDate);
    };
    let target_exe = std::env::current_exe()
        .map_err(|e| format!("Couldn't resolve running executable path: {e}"))?;
    let client = reqwest::Client::builder()
        .user_agent(format!("NakoDesktop/{} (Rune)", current_version()))
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(|e| format!("Failed creating HTTP client: {e}"))?;
    check_and_stage_for(
        &client,
        &manifest_url(),
        &active_pubkey(),
        platform,
        current_version(),
        &target_exe,
        binary_filename(),
        already_staged,
        on_downloading,
    )
    .await
}

/// Swap `staged_path` into `target_exe` atomically (using the rename-out-of-the-way
/// dance on Windows so a running `.exe` can replace itself with zero installer).
pub fn swap_binary(staged_path: &Path, target_exe: &Path) -> Result<(), String> {
    if !staged_path.exists() {
        return Err("Staged update file is missing; check for updates again".into());
    }
    #[cfg(target_os = "windows")]
    {
        let old = old_binary_path(target_exe);
        if old.exists() {
            let _ = fs::remove_file(&old);
        }
        fs::rename(target_exe, &old)
            .map_err(|e| format!("Couldn't move running executable aside: {e}"))?;
        if let Err(e) = fs::rename(staged_path, target_exe) {
            let _ = fs::rename(&old, target_exe);
            return Err(format!("Couldn't move new executable into place: {e}"));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        fs::rename(staged_path, target_exe)
            .map_err(|e| format!("Couldn't replace executable: {e}"))?;
    }
    Ok(())
}

/// Replace the running executable with `staged_path` and spawn the updated binary.
pub fn apply_and_relaunch(staged_path: &Path) -> Result<(), String> {
    let target_exe = std::env::current_exe()
        .map_err(|e| format!("Couldn't resolve running executable path: {e}"))?;
    swap_binary(staged_path, &target_exe)?;
    Command::new(&target_exe)
        .spawn()
        .map_err(|e| format!("Installed update, but failed to relaunch: {e}"))?;
    Ok(())
}
