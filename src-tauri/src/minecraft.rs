// Installing and launching Minecraft: vanilla, with Fabric or with old Forge (e.g. 1.7.10).
// Forge for old versions comes from our backend (prepared by tools/prepare-forge.mjs).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, LazyLock, Mutex};

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::auth::Session;
use crate::config::{backend, paths, safe_join, LAUNCHER_NAME, LAUNCHER_VERSION};
use crate::errors::{Code, LErr, LResult};
use crate::i18n::{t, tv};
use crate::net::{self, DlOptions, DlTask, Progress, ProgressInfo, HTTP};
use crate::versions::{
    flatten_args, lang_code, merge_versions, native_classifier, rules_allow, substitute, Artifact, Features, Library,
    VersionJson,
};

const VERSION_MANIFEST: &str = "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json";
const RESOURCES: &str = "https://resources.download.minecraft.net";
const FABRIC_META: &str = "https://meta.fabricmc.net/v2";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Loader {
    #[serde(rename = "type", default)]
    pub kind: String,
    pub version: Option<String>,
}

/// Report about install progress for the interface: (stage, progress)
pub type Report = Arc<dyn Fn(String, Option<ProgressInfo>) + Send + Sync>;

fn sub(report: &Report, stage: String) -> Progress {
    let r = report.clone();
    Arc::new(move |p: ProgressInfo| r(stage.clone(), Some(p)))
}

// ── Version description ────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ManifestVersion {
    id: String,
    url: String,
    sha1: String,
}
#[derive(Deserialize)]
struct VersionManifest {
    versions: Vec<ManifestVersion>,
}

/// Mojang's list of all versions: downloaded once while the launcher runs
static MANIFEST: Mutex<Option<Arc<VersionManifest>>> = Mutex::new(None);

async fn version_manifest(fresh: bool) -> LResult<Arc<VersionManifest>> {
    let cached = MANIFEST.lock().unwrap().clone();
    if let (false, Some(m)) = (fresh, cached) {
        return Ok(m);
    }
    let m = Arc::new(net::get_json::<VersionManifest>(VERSION_MANIFEST).await?);
    *MANIFEST.lock().unwrap() = Some(m.clone());
    Ok(m)
}

async fn vanilla_json(mc: &str) -> LResult<VersionJson> {
    let mut manifest = version_manifest(false).await?;
    // A version that came out after the list was downloaded — get the list again
    if !manifest.versions.iter().any(|v| v.id == mc) {
        manifest = version_manifest(true).await?;
    }
    let entry = manifest
        .versions
        .iter()
        .find(|v| v.id == mc)
        .ok_or_else(|| LErr::new(Code::Unavailable, tv("err.versionNotFound", &[("version", mc.into())])))?;
    let file = safe_join(&paths().versions, &format!("{mc}/{mc}.json"))?;
    net::download_all(
        vec![DlTask::new(entry.url.clone(), file.clone()).sha1(Some(entry.sha1.clone()))],
        net::no_progress(),
        DlOptions::default(),
    )
    .await?;
    Ok(serde_json::from_slice(&tokio::fs::read(&file).await?)?)
}

#[derive(Deserialize)]
struct FabricLoaderVersion {
    version: String,
    stable: bool,
}
#[derive(Deserialize)]
struct FabricLoaderEntry {
    loader: FabricLoaderVersion,
}

async fn fabric_json(mc: &str, loader_version: Option<&str>) -> LResult<VersionJson> {
    let mut v = loader_version.unwrap_or("latest").to_string();
    if v == "latest" {
        let list: Vec<FabricLoaderEntry> = net::get_json(&format!("{FABRIC_META}/versions/loader/{mc}")).await?;
        let pick = list
            .iter()
            .find(|x| x.loader.stable)
            .or(list.first())
            .ok_or_else(|| LErr::new(Code::Unavailable, tv("err.fabricUnsupported", &[("version", mc.into())])))?;
        v = pick.loader.version.clone();
    }
    net::get_json(&format!("{FABRIC_META}/versions/loader/{mc}/{v}/profile/json")).await
}

static FORGE_VER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d+(\.\d+){2,3}$").unwrap());

/// Forge for an old version — from our backend (libraries at the old Forge addresses no longer exist)
async fn forge_json(server: &GameServer, access_token: &str) -> LResult<VersionJson> {
    let forge = server.loader.version.clone().unwrap_or_default();
    if !FORGE_VER.is_match(&forge) {
        return Err(LErr::new(Code::Unavailable, t("err.forgeNotPrepared")));
    }
    let url = format!("{}/loaders/forge-{}-{}/version.json", backend(), server.minecraft, forge);
    let res = HTTP
        .get(&url)
        .bearer_auth(access_token)
        .header("Cache-Control", "no-store")
        .send()
        .await
        .map_err(|e| LErr::new(Code::Offline, tv("err.http", &[("status", "—".into()), ("url", url.clone())])).with_cause(e))?;
    match res.status().as_u16() {
        401 => return Err(LErr::new(Code::Auth, t("session.expired"))),
        404 => return Err(LErr::new(Code::Unavailable, t("err.forgeNotPrepared"))),
        s if !(200..300).contains(&s) => {
            return Err(LErr::new(Code::Unavailable, tv("err.http", &[("status", s.to_string()), ("url", url)])))
        }
        _ => {}
    }
    Ok(serde_json::from_slice(&res.bytes().await?)?)
}

// ── LWJGL for old versions ─────────────────────────────────────────────────
// Minecraft before 1.8 ships LWJGL 2.9.0/2.9.1 whose sound (OpenAL) crashes on modern Windows.
// We take LWJGL 2.9.4 from Mojang's 1.12.2 description (with their checksums) — like MultiMC/Prism.

const LWJGL_DONOR: &str = "1.12.2";
static OLD_LWJGL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^org\.lwjgl\.lwjgl:lwjgl:2\.9\.[0-3]([.-]|$)").unwrap());

async fn lwjgl_donor(mc: &str) -> Option<VersionJson> {
    if mc == LWJGL_DONOR {
        None
    } else {
        vanilla_json(LWJGL_DONOR).await.ok()
    }
}

/// The version has the old LWJGL that needs replacing
fn has_old_lwjgl(vj: &VersionJson) -> bool {
    vj.libraries.iter().any(|l| OLD_LWJGL.is_match(&l.name))
}

fn with_newer_lwjgl(mut vj: VersionJson, donor: Option<VersionJson>) -> VersionJson {
    let Some(donor) = donor else { return vj };
    if !has_old_lwjgl(&vj) {
        return vj;
    }
    let is_lwjgl = |l: &Library| l.name.starts_with("org.lwjgl.lwjgl:");
    let fresh: Vec<Library> = donor.libraries.iter().filter(|l| is_lwjgl(l)).cloned().collect();
    if fresh.is_empty() {
        return vj;
    }
    let rest: Vec<Library> = vj.libraries.drain(..).filter(|l| !is_lwjgl(l)).collect();
    vj.libraries = [fresh, rest].concat();
    vj
}

// ── Libraries and assets ───────────────────────────────────────────────────

/// Library file: full address (relative — from our backend, then with the token)
fn artifact_task(art: &Artifact, libraries: &Path, token: Option<&str>) -> LResult<DlTask> {
    let own = !(art.url.starts_with("http://") || art.url.starts_with("https://"));
    let url = if own { format!("{}/{}", backend(), art.url.trim_start_matches('/')) } else { art.url.clone() };
    let mut task = DlTask::new(url, safe_join(libraries, &art.path)?).sha1(art.sha1.clone()).size(art.size);
    if let (true, Some(tok)) = (own, token) {
        task.headers.push(("Authorization".into(), format!("Bearer {tok}")));
    }
    Ok(task)
}

struct NativeTask {
    task: DlTask,
    exclude: Vec<String>,
}

fn library_tasks(lib: &Library, libraries: &Path, token: Option<&str>) -> LResult<(Option<DlTask>, Option<NativeTask>)> {
    if !rules_allow(lib.rules.as_ref(), &Features::new()) {
        return Ok((None, None));
    }
    let classifier = native_classifier(lib);
    let base = lib.url.clone().unwrap_or_else(|| "https://libraries.minecraft.net/".into());
    let base = if base.ends_with('/') { base } else { format!("{base}/") };

    let artifact = lib.downloads.as_ref().and_then(|d| d.artifact.as_ref()).filter(|a| !a.url.is_empty());
    let jar = if let Some(a) = artifact {
        Some(artifact_task(a, libraries, token)?)
    } else if lib.natives.is_none() {
        let rel = net::maven_path(&lib.name);
        Some(DlTask::new(format!("{base}{rel}"), safe_join(libraries, &rel)?).sha1(lib.sha1.clone()).size(lib.size))
    } else {
        None
    };

    let native = match classifier {
        None => None,
        Some(c) => {
            let art = lib.downloads.as_ref().and_then(|d| d.classifiers.as_ref()).and_then(|m| m.get(&c));
            let task = match art {
                Some(a) => artifact_task(a, libraries, token)?,
                None => {
                    let name = lib.name.split('@').next().unwrap_or("");
                    let rel = net::maven_path(&format!("{name}:{c}"));
                    DlTask::new(format!("{base}{rel}"), safe_join(libraries, &rel)?)
                }
            };
            let exclude = lib.extract.as_ref().and_then(|e| e.exclude.clone()).unwrap_or_else(|| vec!["META-INF/".into()]);
            Some(NativeTask { task, exclude })
        }
    };
    Ok((jar, native))
}

#[derive(Deserialize)]
struct AssetObject {
    hash: String,
    size: u64,
}
#[derive(Deserialize)]
struct AssetIndex {
    objects: HashMap<String, AssetObject>,
    /// Old versions: files must also be placed under their names
    #[serde(default)]
    r#virtual: bool,
    #[serde(default)]
    map_to_resources: bool,
}

async fn asset_index(vj: &VersionJson, assets: &Path) -> LResult<Option<AssetIndex>> {
    let Some(ai) = &vj.asset_index else { return Ok(None) };
    let idx_file = safe_join(assets, &format!("indexes/{}.json", ai.id))?;
    net::download_all(
        vec![DlTask::new(ai.url.clone(), idx_file.clone()).sha1(ai.sha1.clone()).size(ai.size)],
        net::no_progress(),
        DlOptions::default(),
    )
    .await?;
    Ok(Some(serde_json::from_slice(&tokio::fs::read(&idx_file).await?)?))
}

/// Asset file name is its SHA-1: 40 hex characters
fn is_hash(h: &str) -> bool {
    h.len() == 40 && h.bytes().all(|c| c.is_ascii_hexdigit())
}

fn asset_tasks(idx: Option<&AssetIndex>, assets: &Path) -> Vec<DlTask> {
    let Some(idx) = idx else { return vec![] };
    idx.objects
        .values()
        .filter(|o| is_hash(&o.hash))
        .map(|o| {
            let pre = &o.hash[..2];
            DlTask::new(format!("{RESOURCES}/{pre}/{}", o.hash), assets.join("objects").join(pre).join(&o.hash))
                .sha1(Some(o.hash.clone()))
                .size(Some(o.size))
        })
        .collect()
}

/// Old versions look for sounds and languages by file name, not hash — lay out copies
fn place_legacy_assets(idx: &AssetIndex, assets: &Path, target: &Path) -> LResult<()> {
    for (name, o) in &idx.objects {
        let Ok(dest) = safe_join(target, name) else { continue };
        if !is_hash(&o.hash) {
            continue;
        }
        if std::fs::metadata(&dest).map(|m| m.len() == o.size).unwrap_or(false) {
            continue;
        }
        if let Some(dir) = dest.parent() {
            std::fs::create_dir_all(dir)?;
        }
        std::fs::copy(assets.join("objects").join(&o.hash[..2]).join(&o.hash), &dest)?;
    }
    Ok(())
}

// ── Installation ───────────────────────────────────────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GameServer {
    pub id: String,
    pub name: String,
    pub minecraft: String,
    pub loader: Loader,
    pub address: Option<String>,
}

pub struct Installed {
    pub version: VersionJson,
    pub java_path: PathBuf,
    pub client_jar: PathBuf,
    pub classpath: Vec<PathBuf>,
    pub authlib: PathBuf,
    pub natives_dir: PathBuf,
    /// Where assets were placed for old versions (otherwise the normal assets folder)
    pub game_assets: PathBuf,
}

/// verify — full check of all files by checksums ("Verify files" button). Returns (install, downloaded count)
pub async fn install(server: &GameServer, report: Report, verify: bool, token: Option<&str>) -> LResult<(Installed, u64)> {
    let p = paths();
    let dl = DlOptions { verify, ..Default::default() };
    let loader = server.loader.kind.to_lowercase();
    let loader = if loader.is_empty() { "vanilla".to_string() } else { loader };
    let mut downloaded = 0u64;

    report(t("stage.version"), None);
    let mut vanilla = vanilla_json(&server.minecraft).await?;
    // The newer LWJGL is fetched only for versions that need it
    if has_old_lwjgl(&vanilla) {
        vanilla = with_newer_lwjgl(vanilla, lwjgl_donor(&server.minecraft).await);
    }
    let version = match loader.as_str() {
        "fabric" => merge_versions(fabric_json(&server.minecraft, server.loader.version.as_deref()).await?, vanilla.clone()),
        "forge" => {
            let tok = token.ok_or_else(|| LErr::new(Code::Auth, t("session.expired")))?;
            report(tv("stage.loader", &[("loader", "Forge".into())]), None);
            merge_versions(forge_json(server, tok).await?, vanilla.clone())
        }
        "vanilla" => vanilla.clone(),
        other => return Err(LErr::new(Code::Unknown, tv("err.loaderUnknown", &[("loader", other.into())]))),
    };

    // Old versions (Java 8) — fresh Java 8, because the old one from Mojang doesn't trust vyrii.net's certificate
    let jv = vanilla.java_version.clone().unwrap_or_default();
    let component = if jv.component.is_empty() { "jre-legacy".to_string() } else { jv.component.clone() };
    let major = if jv.major_version == 0 { 8 } else { jv.major_version };
    let java_progress = sub(&report, t("stage.java"));
    let java_path = if component == "jre-legacy" || major <= 8 {
        crate::java::ensure_java8(java_progress, dl.clone()).await?
    } else {
        crate::java::ensure_java(&component, java_progress, dl.clone()).await?
    };

    report(t("stage.authlib"), None);
    let (authlib, got) = crate::authlib::ensure(verify).await?;
    if got {
        downloaded += 1;
    }

    let client_jar = safe_join(&p.versions, &format!("{0}/{0}.jar", vanilla.id))?;
    let mut jar_tasks = Vec::new();
    let mut natives = Vec::new();
    for lib in &version.libraries {
        let (jar, native) = library_tasks(lib, &p.libraries, token)?;
        jar_tasks.extend(jar);
        natives.extend(native);
    }
    let client = vanilla
        .downloads
        .as_ref()
        .and_then(|d| d.client.clone())
        .ok_or_else(|| LErr::new(Code::Unavailable, t("err.noClient")))?;
    let mut all = vec![DlTask::new(client.url.clone(), client_jar.clone()).sha1(client.sha1.clone()).size(client.size)];
    all.extend(jar_tasks.iter().cloned());
    all.extend(natives.iter().map(|n| n.task.clone()));
    downloaded += net::download_all(all, sub(&report, t("stage.minecraft")), dl.clone()).await?;

    // Native libraries of old versions (LWJGL 2 etc.) are unpacked into a separate folder.
    // Only when they changed: what was unpacked is remembered in .extracted (path, size, time of each archive).
    let natives_dir = safe_join(&p.versions, &format!("{}/natives", version.id))?;
    tokio::fs::create_dir_all(&natives_dir).await?;
    if !natives.is_empty() {
        let mut stamp = String::new();
        for n in &natives {
            let meta = tokio::fs::metadata(&n.task.dest).await?;
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |d| d.as_secs());
            stamp.push_str(&format!("{}|{}|{}\n", n.task.dest.display(), meta.len(), mtime));
        }
        let stamp_file = natives_dir.join(".extracted");
        let unpacked = std::fs::read_dir(&natives_dir).map(|r| r.count() > 1).unwrap_or(false);
        let same = !verify && unpacked && tokio::fs::read_to_string(&stamp_file).await.map_or(false, |s| s == stamp);
        if !same {
            for n in &natives {
                let bytes = tokio::fs::read(&n.task.dest).await?;
                let dir = natives_dir.clone();
                let exclude = n.exclude.clone();
                tokio::task::spawn_blocking(move || {
                    crate::ziputil::extract(&bytes, &dir, &|name: &str| !exclude.iter().any(|ex| name.starts_with(ex.as_str())))
                })
                .await
                .map_err(|e| LErr::new(Code::Unknown, e.to_string()))??;
            }
            let _ = tokio::fs::write(&stamp_file, &stamp).await;
        }
    }

    let idx = asset_index(&vanilla, &p.assets).await?;
    downloaded += net::download_all(asset_tasks(idx.as_ref(), &p.assets), sub(&report, t("stage.assets")), dl.clone()).await?;
    let mut game_assets = p.assets.clone();
    if let Some(idx) = &idx {
        let target = if idx.map_to_resources {
            Some(p.instance(&server.id).join("resources"))
        } else if idx.r#virtual {
            vanilla.asset_index.as_ref().and_then(|ai| safe_join(&p.assets, &format!("virtual/{}", ai.id)).ok())
        } else {
            None
        };
        if let Some(target) = target {
            place_legacy_assets(idx, &p.assets, &target)?;
            game_assets = target;
        }
    }

    let mut seen = HashSet::new();
    let classpath: Vec<PathBuf> = jar_tasks.iter().map(|t| t.dest.clone()).filter(|d| seen.insert(d.clone())).collect();
    Ok((Installed { version, java_path, client_jar, classpath, authlib, natives_dir, game_assets }, downloaded))
}

// ── Launch ─────────────────────────────────────────────────────────────────

pub struct LaunchOptions {
    pub memory_mb: u64,
    pub window: Option<(u32, u32)>,
    pub fullscreen: bool,
    /// Game language for the first start (e.g. "uk_ua")
    pub game_lang: String,
    pub env: Vec<(String, String)>,
}

pub fn launch(server: &GameServer, session: &Session, inst: &Installed, opts: &LaunchOptions) -> LResult<Child> {
    let p = paths();
    let game_dir = p.instance(&server.id);
    std::fs::create_dir_all(&game_dir)?;
    std::fs::create_dir_all(&inst.natives_dir)?;

    // First start: set the game language like in the launcher (later the player changes it in the game)
    let options_file = game_dir.join("options.txt");
    if !options_file.exists() {
        std::fs::write(&options_file, format!("lang:{}\n", lang_code(&server.minecraft, &opts.game_lang)))?;
    }

    let vj = &inst.version;
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut cp: Vec<String> = inst.classpath.iter().map(|x| x.display().to_string()).collect();
    cp.push(inst.client_jar.display().to_string());
    let (w, h) = opts.window.unwrap_or((854, 480));
    let vars: HashMap<&str, String> = HashMap::from([
        ("auth_player_name", session.profile.name.clone()),
        ("auth_uuid", session.profile.id.clone()),
        ("auth_access_token", session.access_token.clone()),
        ("auth_session", session.access_token.clone()),
        ("clientid", session.client_token.clone()),
        ("auth_xuid", "0".into()),
        ("user_type", "mojang".into()),
        ("user_properties", "{}".into()),
        ("version_name", vj.id.clone()),
        ("version_type", LAUNCHER_NAME.into()),
        ("game_directory", game_dir.display().to_string()),
        ("assets_root", p.assets.display().to_string()),
        ("game_assets", inst.game_assets.display().to_string()),
        ("assets_index_name", vj.asset_index.as_ref().map(|a| a.id.clone()).unwrap_or_default()),
        ("natives_directory", inst.natives_dir.display().to_string()),
        ("library_directory", p.libraries.display().to_string()),
        ("classpath_separator", sep.into()),
        ("classpath", cp.join(sep)),
        ("launcher_name", LAUNCHER_NAME.into()),
        ("launcher_version", LAUNCHER_VERSION.into()),
        ("resolution_width", w.to_string()),
        ("resolution_height", h.to_string()),
    ]);
    let mut features = Features::new();
    features.insert("has_custom_resolution".into(), opts.window.is_some() && !opts.fullscreen);

    let jvm: Vec<String> = match vj.arguments.as_ref().and_then(|a| a.jvm.as_ref()) {
        Some(j) => flatten_args(Some(j), &features),
        None => vec!["-Djava.library.path=${natives_directory}".into(), "-cp".into(), "${classpath}".into()],
    };
    let mut game: Vec<String> = match vj.arguments.as_ref().and_then(|a| a.game.as_ref()) {
        Some(g) => flatten_args(Some(g), &features),
        None => vj.minecraft_arguments.clone().unwrap_or_default().split(' ').filter(|s| !s.is_empty()).map(String::from).collect(),
    };
    let new_style_game = vj.arguments.as_ref().and_then(|a| a.game.as_ref()).is_some();
    // The old argument format doesn't know about window size — add it ourselves
    if !new_style_game {
        if let (Some((w, h)), false) = (opts.window, opts.fullscreen) {
            game.extend(["--width".into(), w.to_string(), "--height".into(), h.to_string()]);
        }
    }
    let mut args: Vec<String> = vec![
        format!("-javaagent:{}={}/api/yggdrasil/", inst.authlib.display(), backend()),
        format!("-Xmx{}M", opts.memory_mb),
        format!("-Xms{}M", opts.memory_mb.min(1024)),
    ];
    // Forge 1.7.10: don't stop because of a "modified" game file (the launcher installs it itself, from Mojang)
    if vj.forge.is_some() {
        args.push("-Dfml.ignoreInvalidMinecraftCertificates=true".into());
        args.push("-Dfml.ignorePatchDiscrepancies=true".into());
    }
    args.extend(substitute(&jvm, &vars));
    args.push(vj.main_class.clone().unwrap_or_default());
    args.extend(substitute(&game, &vars));
    if opts.fullscreen {
        args.push("--fullscreen".into());
    }

    // Launch log (the token is hidden)
    use std::io::Write;
    let log_path = game_dir.join("launcher-log.txt");
    let mut log = std::fs::File::create(&log_path)?;
    let shown: Vec<String> =
        args.iter().map(|a| if a == &session.access_token { "<токен приховано>".to_string() } else { a.clone() }).collect();
    writeln!(log, "> {} {}\n", inst.java_path.display(), shown.join(" "))?;

    let mut cmd = Command::new(&inst.java_path);
    cmd.args(&args)
        .current_dir(&game_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log.try_clone()?))
        .stderr(Stdio::from(log.try_clone()?));
    for (k, v) in &opts.env {
        cmd.env(k, v);
    }
    cmd.spawn().map_err(|e| LErr::new(Code::Java, tv("game.javaFailed", &[("error", e.to_string())])).with_cause(e))
}
