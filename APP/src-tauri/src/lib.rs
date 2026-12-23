use serde::Serialize;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

// Danh sách đuôi file được coi là "mọi định dạng audio/video phổ biến". Lưu ý: quét được không
// có nghĩa webview phát được — codec lạ (vd .ape, .dts thô) vẫn hiện trong danh sách nhưng bấm
// play có thể báo lỗi vì WebView2 không decode được, đây là giới hạn của trình duyệt chứ không
// phải lỗi quét file.
const AUDIO_EXT: [&str; 22] = [
    "mp3", "wav", "flac", "ogg", "m4a", "aac", "wma", "aiff", "aif", "opus", "alac", "ape", "mka",
    "amr", "au", "ra", "caf", "ac3", "dts", "dsf", "tta", "wv",
];
const VIDEO_EXT: [&str; 20] = [
    "mp4", "mov", "mkv", "webm", "avi", "m4v", "wmv", "flv", "mpg", "mpeg", "ts", "m2ts", "mts",
    "3gp", "3g2", "ogv", "vob", "asf", "divx", "mxf",
];

#[derive(Serialize, Clone)]
pub struct MediaFile {
    pub name: String,
    pub path: String,
    pub size: u64,
    /// thời điểm tạo file (mili giây kể từ 1970), 0 nếu hệ thống không xác định được
    pub created: u64,
    /// "audio" hoặc "video"
    pub kind: String,
}

#[derive(Serialize, Clone)]
pub struct FolderTab {
    pub label: String,
    pub path: String,
    pub files: Vec<MediaFile>,
}

fn media_kind(ext: &str) -> Option<&'static str> {
    let e = ext.to_lowercase();
    if AUDIO_EXT.contains(&e.as_str()) {
        Some("audio")
    } else if VIDEO_EXT.contains(&e.as_str()) {
        Some("video")
    } else {
        None
    }
}

fn dir_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| p.to_string_lossy().to_string())
}

fn to_media_file(p: &Path) -> Option<MediaFile> {
    let kind = media_kind(p.extension()?.to_str()?)?;
    let meta = std::fs::metadata(p).ok();
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let created = meta
        .and_then(|m| m.created().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    Some(MediaFile { name: dir_name(p), path: p.to_string_lossy().to_string(), size, created, kind: kind.to_string() })
}

/// Quét đệ quy (giới hạn độ sâu 8 cấp) mọi file audio/video trong `dir`, bỏ qua thư mục ẩn (tên bắt đầu bằng dấu chấm).
fn collect_media(dir: &Path, out: &mut Vec<MediaFile>, depth: u8) {
    if depth > 8 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            let hidden = p.file_name().map_or(false, |n| n.to_string_lossy().starts_with('.'));
            if !hidden {
                collect_media(&p, out, depth + 1);
            }
        } else if let Some(mf) = to_media_file(&p) {
            out.push(mf);
        }
    }
}

/// File audio/video nằm trực tiếp trong `dir` (không đệ quy vào thư mục con).
fn direct_media(dir: &Path) -> Vec<MediaFile> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else { return out };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_file() {
            if let Some(mf) = to_media_file(&p) {
                out.push(mf);
            }
        }
    }
    sort_files(&mut out);
    out
}

fn sort_files(files: &mut [MediaFile]) {
    files.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
}

/// Quét thư mục gốc:
/// - Có thư mục con: mỗi thư mục con trực tiếp thành 1 tab (quét đệ quy mọi file bên trong, kể cả nằm sâu hơn).
///   Tab đầu tiên luôn là "Tất cả" — gộp MỌI file audio trong toàn bộ cây thư mục (gốc + mọi thư mục con).
///   Nếu gốc có file lẻ nằm thẳng trong nó thì tab thứ 2 là "Chính" chứa riêng các file đó.
/// - Không có thư mục con nào: trả về đúng 1 tab chứa các file nằm thẳng trong thư mục gốc.
#[tauri::command]
async fn scan_root(dir: String) -> Result<Vec<FolderTab>, String> {
    // đọc đĩa ở luồng phụ để lúc mở app / quét lại cửa sổ không bị treo, vẫn kéo được
    tauri::async_runtime::spawn_blocking(move || scan_root_sync(dir))
        .await
        .map_err(|e| format!("Lỗi quét thư mục: {e}"))?
}

fn scan_root_sync(dir: String) -> Result<Vec<FolderTab>, String> {
    let root = Path::new(&dir);
    if !root.is_dir() {
        return Err("Đường dẫn không phải thư mục hợp lệ".into());
    }
    let entries = std::fs::read_dir(root).map_err(|e| format!("Không đọc được thư mục: {e}"))?;
    let mut subdirs: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .filter(|p| !p.file_name().map_or(false, |n| n.to_string_lossy().starts_with('.')))
        .collect();
    subdirs.sort_by(|a, b| dir_name(a).to_lowercase().cmp(&dir_name(b).to_lowercase()));

    if subdirs.is_empty() {
        let files = direct_media(root);
        return Ok(vec![FolderTab { label: dir_name(root), path: dir.clone(), files }]);
    }

    let root_files = direct_media(root);
    let mut sub_tabs = Vec::new();
    for sub in &subdirs {
        let mut files = Vec::new();
        collect_media(sub, &mut files, 0);
        sort_files(&mut files);
        sub_tabs.push(FolderTab { label: dir_name(sub), path: sub.to_string_lossy().to_string(), files });
    }

    // Tab "Tất cả": gộp mọi file audio từ root_files + mọi tab thư mục con, không đệ quy lại từ đĩa.
    let mut all_audio: Vec<MediaFile> = root_files.iter().filter(|f| f.kind == "audio").cloned().collect();
    for t in &sub_tabs {
        all_audio.extend(t.files.iter().filter(|f| f.kind == "audio").cloned());
    }
    sort_files(&mut all_audio);

    let mut tabs = vec![FolderTab { label: "Tất cả".to_string(), path: dir.clone(), files: all_audio }];
    if !root_files.is_empty() {
        tabs.push(FolderTab { label: "Chính".to_string(), path: dir.clone(), files: root_files });
    }
    tabs.extend(sub_tabs);
    Ok(tabs)
}

/// Đường dẫn file và icon (base64) hiện theo con trỏ khi kéo file audio/video ra ngoài app (vào CapCut).
#[tauri::command]
fn media_drag(path: String) -> Result<serde_json::Value, String> {
    use base64::Engine;
    if !Path::new(&path).exists() {
        return Err("File không còn tồn tại trên ổ đĩa".into());
    }
    // Icon nhỏ (32x32) để icon kéo không che khuất quá nhiều khi rê ra ngoài app.
    let icon = base64::engine::general_purpose::STANDARD.encode(include_bytes!("../icons/32x32.png"));
    Ok(serde_json::json!({ "path": path, "icon": format!("data:image/png;base64,{icon}") }))
}

/// Mở Windows Explorer và bôi đen đúng file này (tương đương chuột phải > "Mở vị trí tệp").
#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    if !Path::new(&path).exists() {
        return Err("File không còn tồn tại trên ổ đĩa".into());
    }
    std::process::Command::new("explorer")
        .arg(format!("/select,{path}"))
        .spawn()
        .map_err(|e| format!("Không mở được Explorer: {e}"))?;
    Ok(())
}

/// Tạo thư mục con mới ngay trong thư mục gốc đang quét (tương ứng 1 tab mới sau khi quét lại).
#[tauri::command]
fn create_subfolder(root: String, name: String) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("Tên thư mục không được để trống".into());
    }
    const INVALID: [char; 8] = ['/', '\\', ':', '*', '?', '"', '<', '>'];
    if name.contains(INVALID) || name == "." || name == ".." {
        return Err("Tên thư mục chứa ký tự không hợp lệ".into());
    }
    let path = Path::new(&root).join(name);
    if path.exists() {
        return Err("Thư mục này đã tồn tại".into());
    }
    std::fs::create_dir(&path).map_err(|e| format!("Không tạo được thư mục: {e}"))?;
    Ok(path.to_string_lossy().to_string())
}

/// Di chuyển file sang thư mục khác trên ổ đĩa (kéo thẻ file thả vào tab). Nếu trùng tên ở đích,
/// tự thêm hậu tố (1), (2)... thay vì ghi đè. `rename` có thể lỗi khi khác ổ đĩa, lúc đó chép rồi xoá gốc.
#[tauri::command]
fn move_to_folder(path: String, target_dir: String) -> Result<String, String> {
    let src = Path::new(&path);
    if !src.exists() {
        return Err("File không còn tồn tại trên ổ đĩa".into());
    }
    let target = Path::new(&target_dir);
    if !target.is_dir() {
        return Err("Thư mục đích không hợp lệ".into());
    }
    let file_name = src.file_name().ok_or("Tên file không hợp lệ")?;
    let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
    let ext = src.extension().and_then(|e| e.to_str());

    let mut dest = target.join(file_name);
    let mut n = 1;
    while dest.exists() && dest != src {
        let candidate_name = match ext {
            Some(e) => format!("{stem} ({n}).{e}"),
            None => format!("{stem} ({n})"),
        };
        dest = target.join(candidate_name);
        n += 1;
    }
    if dest == src {
        return Ok(path);
    }

    if std::fs::rename(src, &dest).is_err() {
        std::fs::copy(src, &dest).map_err(|e| format!("Không di chuyển được file: {e}"))?;
        std::fs::remove_file(src).map_err(|e| format!("Không xoá được file gốc sau khi chép: {e}"))?;
    }
    Ok(dest.to_string_lossy().to_string())
}

/// Xoá file gốc bằng cách đưa vào Thùng rác của Windows (khôi phục được), không xoá vĩnh viễn.
/// Thường thất bại khi có chương trình khác (trình phát nhạc/video, app này đang xem trước...)
/// đang mở sẵn file, nên thông báo lỗi phải nói rõ khả năng đó thay vì chỉ in lỗi hệ thống.
#[tauri::command]
fn delete_to_recycle_bin(path: String) -> Result<(), String> {
    if !Path::new(&path).exists() {
        return Err("File không còn tồn tại trên ổ đĩa".into());
    }
    trash::delete(&path).map_err(|e| {
        format!(
            "Không xoá được file, có thể file đang bị một chương trình khác (trình phát nhạc/video, app khác) mở sẵn. Hãy đóng chương trình đó rồi thử lại. (Chi tiết: {e})"
        )
    })?;
    Ok(())
}

// ─── Backup gốc + chỉnh sửa audio bằng ffmpeg ───────────────────────────────

fn backups_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Không lấy được thư mục dữ liệu app: {e}"))?
        .join("backups");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Không tạo được thư mục backup: {e}"))?;
    Ok(dir)
}

fn backup_index_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(backups_dir(app)?.join("index.json"))
}

/// Danh sách ánh xạ: đường dẫn file gốc -> tên file backup (nằm trong thư mục backups).
fn load_backup_index(app: &AppHandle) -> Result<HashMap<String, String>, String> {
    let idx_path = backup_index_path(app)?;
    if !idx_path.exists() {
        return Ok(HashMap::new());
    }
    let raw = std::fs::read_to_string(&idx_path).map_err(|e| format!("Không đọc được danh sách backup: {e}"))?;
    serde_json::from_str(&raw).map_err(|e| format!("Danh sách backup hỏng: {e}"))
}

fn save_backup_index(app: &AppHandle, index: &HashMap<String, String>) -> Result<(), String> {
    let idx_path = backup_index_path(app)?;
    let raw = serde_json::to_string_pretty(index).map_err(|e| format!("Không mã hoá được danh sách backup: {e}"))?;
    std::fs::write(&idx_path, raw).map_err(|e| format!("Không ghi được danh sách backup: {e}"))
}

/// Tên file backup duy nhất cho mỗi đường dẫn gốc (băm đường dẫn + giữ tên file gốc cho dễ nhận biết).
fn backup_filename_for(path: &str) -> String {
    let mut hasher = DefaultHasher::new();
    path.hash(&mut hasher);
    let hash = hasher.finish();
    let name = Path::new(path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "file".to_string());
    format!("{hash:x}_{name}")
}

#[tauri::command]
fn has_backup(app: AppHandle, path: String) -> Result<bool, String> {
    let index = load_backup_index(&app)?;
    Ok(index.contains_key(&path))
}

#[tauri::command]
fn restore_original(app: AppHandle, path: String) -> Result<(), String> {
    let index = load_backup_index(&app)?;
    let backup_name = index.get(&path).ok_or("Chưa có bản sao lưu cho file này")?;
    let backup_path = backups_dir(&app)?.join(backup_name);
    if !backup_path.exists() {
        return Err("File sao lưu không còn tồn tại trên ổ đĩa".into());
    }
    std::fs::copy(&backup_path, &path).map_err(|e| format!("Không khôi phục được: {e}"))?;
    Ok(())
}

fn ffmpeg_callable_via_path() -> bool {
    std::process::Command::new("ffmpeg")
        .arg("-version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Tìm ffmpeg.exe đã cài qua winget (gói Gyan.FFmpeg), thường nằm ở
/// %LOCALAPPDATA%\Microsoft\WinGet\Packages\Gyan.FFmpeg_*\ffmpeg-*\bin\ffmpeg.exe.
fn find_ffmpeg_in_winget() -> Option<PathBuf> {
    let local_appdata = std::env::var("LOCALAPPDATA").ok()?;
    let packages_dir = Path::new(&local_appdata).join("Microsoft").join("WinGet").join("Packages");
    let entries = std::fs::read_dir(&packages_dir).ok()?;
    for entry in entries.flatten() {
        let p = entry.path();
        let name = p.file_name()?.to_string_lossy().to_string();
        if !name.starts_with("Gyan.FFmpeg") {
            continue;
        }
        let Ok(sub_entries) = std::fs::read_dir(&p) else { continue };
        for sub in sub_entries.flatten() {
            let sub_path = sub.path();
            let sub_name = sub_path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
            if sub_name.starts_with("ffmpeg-") {
                let exe = sub_path.join("bin").join("ffmpeg.exe");
                if exe.exists() {
                    return Some(exe);
                }
            }
        }
    }
    None
}

/// Đảm bảo có ffmpeg dùng được: gọi trực tiếp qua PATH, hoặc tìm bản cài qua winget, hoặc tự cài
/// (winget install Gyan.FFmpeg) nếu chưa có trên máy. Trả về đường dẫn (hoặc tên lệnh) để gọi ffmpeg.
#[tauri::command]
fn ensure_ffmpeg() -> Result<String, String> {
    if ffmpeg_callable_via_path() {
        return Ok("ffmpeg".to_string());
    }
    if let Some(exe) = find_ffmpeg_in_winget() {
        return Ok(exe.to_string_lossy().to_string());
    }
    let status = std::process::Command::new("winget")
        .args([
            "install", "--id", "Gyan.FFmpeg", "-e",
            "--accept-package-agreements", "--accept-source-agreements", "--silent",
        ])
        .status()
        .map_err(|e| format!("Không chạy được winget để cài ffmpeg: {e}"))?;
    if !status.success() {
        return Err("Cài ffmpeg qua winget thất bại. Vui lòng cài thủ công (winget install Gyan.FFmpeg).".into());
    }
    if ffmpeg_callable_via_path() {
        return Ok("ffmpeg".to_string());
    }
    find_ffmpeg_in_winget()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| "Đã cài xong nhưng không tìm thấy ffmpeg.exe".to_string())
}

/// Cắt đoạn [start_sec, end_sec) và chỉnh âm lượng (1.0 = giữ nguyên, 1.5 = tăng 50%...) của file
/// audio, rồi ghi đè lên file gốc. Luôn tạo bản sao lưu gốc (chỉ lần đầu sửa) trước khi ghi đè, để
/// có thể khôi phục lại bất cứ lúc nào qua `restore_original`.
#[tauri::command]
fn edit_audio(app: AppHandle, path: String, start_sec: f64, end_sec: f64, volume: f64) -> Result<(), String> {
    let src = Path::new(&path);
    if !src.exists() {
        return Err("File không còn tồn tại trên ổ đĩa".into());
    }
    if end_sec <= start_sec {
        return Err("Khoảng cắt không hợp lệ".into());
    }

    let mut index = load_backup_index(&app)?;
    if !index.contains_key(&path) {
        let backup_name = backup_filename_for(&path);
        let backup_path = backups_dir(&app)?.join(&backup_name);
        std::fs::copy(src, &backup_path).map_err(|e| format!("Không tạo được bản sao lưu gốc: {e}"))?;
        index.insert(path.clone(), backup_name);
        save_backup_index(&app, &index)?;
    }

    let ffmpeg = ensure_ffmpeg()?;
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("mp3");
    let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("output");
    // Giữ đuôi gốc ở cuối cùng (vd "bai_hat.tmp_edit.mp3") để ffmpeg nhận đúng định dạng xuất ra.
    let tmp_path = src.with_file_name(format!("{stem}.tmp_edit.{ext}"));
    let duration = (end_sec - start_sec).max(0.01);

    let status = std::process::Command::new(&ffmpeg)
        .arg("-y")
        .arg("-i")
        .arg(&path)
        .arg("-ss")
        .arg(start_sec.to_string())
        .arg("-t")
        .arg(duration.to_string())
        .arg("-filter:a")
        .arg(format!("volume={volume}"))
        .arg(&tmp_path)
        .status()
        .map_err(|e| format!("Không chạy được ffmpeg: {e}"))?;

    if !status.success() {
        let _ = std::fs::remove_file(&tmp_path);
        return Err("ffmpeg xử lý thất bại, file gốc chưa bị thay đổi".into());
    }

    std::fs::rename(&tmp_path, src).map_err(|e| format!("Không ghi đè được file gốc: {e}"))?;
    Ok(())
}

/// Thư mục chứa bản nháp preview tạm — tách riêng khỏi thư mục backup để không lẫn với bản sao lưu gốc.
fn previews_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Không lấy được thư mục dữ liệu app: {e}"))?
        .join("previews");
    std::fs::create_dir_all(&dir).map_err(|e| format!("Không tạo được thư mục nháp: {e}"))?;
    Ok(dir)
}

/// Tên file nháp duy nhất cho mỗi đường dẫn gốc (ghi đè mỗi lần render lại, không tích tụ file thừa).
fn preview_filename_for(path: &str, ext: &str) -> String {
    let mut hasher = DefaultHasher::new();
    path.hash(&mut hasher);
    format!("{:x}.{ext}", hasher.finish())
}

/// Render 1 bản nháp (đã cắt + chỉnh âm lượng) ra file tạm để nghe thử đúng kết quả thật sẽ lưu, kể
/// cả khi tăng âm lượng vượt quá 100% — thứ mà thẻ <audio> của trình duyệt không làm được. Không
/// đụng vào file gốc hay bản sao lưu, chỉ tạo/ghi đè 1 file nháp riêng.
#[tauri::command]
fn render_preview(app: AppHandle, path: String, start_sec: f64, end_sec: f64, volume: f64) -> Result<String, String> {
    let src = Path::new(&path);
    if !src.exists() {
        return Err("File không còn tồn tại trên ổ đĩa".into());
    }
    if end_sec <= start_sec {
        return Err("Khoảng cắt không hợp lệ".into());
    }
    let ffmpeg = ensure_ffmpeg()?;
    let ext = src.extension().and_then(|e| e.to_str()).unwrap_or("mp3");
    let out_path = previews_dir(&app)?.join(preview_filename_for(&path, ext));
    let duration = (end_sec - start_sec).max(0.01);

    let status = std::process::Command::new(&ffmpeg)
        .arg("-y")
        .arg("-i")
        .arg(&path)
        .arg("-ss")
        .arg(start_sec.to_string())
        .arg("-t")
        .arg(duration.to_string())
        .arg("-filter:a")
        .arg(format!("volume={volume}"))
        .arg(&out_path)
        .status()
        .map_err(|e| format!("Không chạy được ffmpeg: {e}"))?;

    if !status.success() {
        return Err("Không tạo được bản nháp để nghe thử".into());
    }
    Ok(out_path.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_drag::init())
        .invoke_handler(tauri::generate_handler![
            scan_root, media_drag, reveal_in_explorer, delete_to_recycle_bin, create_subfolder, move_to_folder,
            has_backup, restore_original, edit_audio, ensure_ffmpeg, render_preview
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
