//! Built-in Upgrade Manager commands: live updater state, check/download/install,
//! and GitHub Releases inspection.

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

use super::CommandError;
use super::ai::HttpClient;
use super::insights::Browser;
use crate::app::updates::{self, UpdateSnapshot};

const RELEASES_API_URL: &str =
    "https://api.github.com/repos/chillyhtpt/moustache/releases?per_page=12";
const REPO_URL_PREFIX: &str = "https://github.com/chillyhtpt/moustache/";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseAsset {
    pub name: String,
    pub download_url: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubRelease {
    pub tag_name: String,
    pub version: String,
    pub name: String,
    pub body: String,
    pub published_at: String,
    pub prerelease: bool,
    pub html_url: String,
    pub assets: Vec<ReleaseAsset>,
}

#[derive(Debug, Deserialize)]
struct ApiAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

#[derive(Debug, Deserialize)]
struct ApiRelease {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    published_at: Option<String>,
    prerelease: bool,
    draft: bool,
    html_url: String,
    assets: Vec<ApiAsset>,
}

#[tauri::command]
pub fn get_update_status(app: AppHandle) -> UpdateSnapshot {
    updates::snapshot(&app)
}

#[tauri::command]
pub fn check_for_updates(app: AppHandle, auto_download: Option<bool>) -> UpdateSnapshot {
    updates::check(&app, true, auto_download.unwrap_or(false));
    updates::snapshot(&app)
}

#[tauri::command]
pub fn download_update(app: AppHandle) -> UpdateSnapshot {
    updates::download_available(&app, true);
    updates::snapshot(&app)
}

#[tauri::command]
pub fn install_update(app: AppHandle) -> UpdateSnapshot {
    updates::restart_when_idle(&app);
    updates::snapshot(&app)
}

#[tauri::command]
pub async fn fetch_github_releases(
    app: AppHandle,
    http: State<'_, HttpClient>,
) -> Result<Vec<GithubRelease>, CommandError> {
    let version = app.package_info().version.to_string();
    let response = http
        .0
        .get(RELEASES_API_URL)
        .header("User-Agent", format!("Moustache/{version}"))
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|err| CommandError::new("network", err))?
        .error_for_status()
        .map_err(|err| CommandError::new("network", err))?;

    let api_releases: Vec<ApiRelease> = response
        .json()
        .await
        .map_err(|err| CommandError::new("network", err))?;

    Ok(api_releases
        .into_iter()
        .filter(|rel| !rel.draft)
        .map(|rel| {
            let clean_version = rel.tag_name.trim_start_matches('v').to_owned();
            let title = rel
                .name
                .filter(|n| !n.trim().is_empty())
                .unwrap_or_else(|| format!("Moustache {}", rel.tag_name));
            GithubRelease {
                tag_name: rel.tag_name,
                version: clean_version,
                name: title,
                body: rel.body.unwrap_or_default(),
                published_at: rel
                    .published_at
                    .as_deref()
                    .and_then(|s| s.split('T').next())
                    .unwrap_or("")
                    .to_owned(),
                prerelease: rel.prerelease,
                html_url: rel.html_url,
                assets: rel
                    .assets
                    .into_iter()
                    .map(|a| ReleaseAsset {
                        name: a.name,
                        download_url: a.browser_download_url,
                        size: a.size,
                    })
                    .collect(),
            }
        })
        .collect())
}

#[tauri::command]
pub fn open_release_url(url: String, browser: State<'_, Browser>) -> Result<(), CommandError> {
    if !url.starts_with(REPO_URL_PREFIX) {
        return Err(CommandError::new(
            "invalid",
            "Only official Moustache GitHub release URLs can be opened.",
        ));
    }
    browser
        .0
        .open_url(&url)
        .map_err(|err| CommandError::new("platform", err))
}
