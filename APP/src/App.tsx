import { useEffect, useMemo, useRef, useState } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import TitleBar from "./TitleBar";
import SettingsPanel from "./SettingsPanel";
import AudioEditPopup from "./AudioEditPopup";

interface MediaFileRaw { name: string; path: string; size: number; kind: "audio" | "video" }
interface FolderTabRaw { label: string; path: string; files: MediaFileRaw[] }
interface Item extends MediaFileRaw {
  url: string;
  duration: number | null;
  waveDone: boolean;
}
interface Tab { label: string; path: string; items: Item[] }

const STORAGE_KEY = "libraryedit_root_dir";
const DISPLAY_NAMES_KEY = "libraryedit_display_names";
const FAVORITES_KEY = "libraryedit_favorites";

function fmtSize(bytes: number) {
  return bytes > 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${(bytes / 1e3).toFixed(0)} KB`;
}
function fmtTime(sec: number | null) {
  if (sec == null || isNaN(sec)) return "--:--";
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}
/// Bỏ đuôi file (.mp3, .mp4...) khỏi tên hiển thị. File ẩn (tên bắt đầu bằng dấu chấm) giữ nguyên.
function stripExt(name: string) {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(0, idx) : name;
}

function MediaCard({
  it,
  displayName,
  isEditing,
  isFavorite,
  playingPath,
  onToggle,
  onDragStart,
  onContextMenu,
  onRenameSubmit,
  onRenameCancel,
  observeWave,
  registerVideoRef,
  onEndedVideo,
  dragged,
}: {
  it: Item;
  displayName: string;
  isEditing: boolean;
  isFavorite: boolean;
  playingPath: string | null;
  onToggle: (it: Item) => void;
  onDragStart: (e: React.MouseEvent, it: Item) => void;
  onContextMenu: (e: React.MouseEvent, it: Item) => void;
  onRenameSubmit: (it: Item, value: string) => void;
  onRenameCancel: () => void;
  observeWave: (el: HTMLDivElement | null, it: Item) => void;
  registerVideoRef: (path: string, el: HTMLVideoElement | null) => void;
  onEndedVideo: (path: string) => void;
  dragged: React.MutableRefObject<boolean>;
}) {
  const isVideo = it.kind === "video";
  const playing = playingPath === it.path;
  return (
    <div
      className={`neu-card ${playing ? "playing" : ""} ${isVideo ? "video-card" : ""} ${isFavorite ? "is-fav" : ""}`}
      ref={isVideo ? undefined : (el) => observeWave(el, it)}
      onMouseDown={(e) => onDragStart(e, it)}
      onClick={() => { if (!dragged.current) onToggle(it); }}
      onContextMenu={(e) => onContextMenu(e, it)}
      title={displayName}
    >
      {isEditing ? (
        <input
          className="fname-edit"
          defaultValue={displayName}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === "Enter") onRenameSubmit(it, e.currentTarget.value);
            else if (e.key === "Escape") onRenameCancel();
          }}
          onBlur={(e) => onRenameSubmit(it, e.currentTarget.value)}
        />
      ) : (
        <div className="fname">{displayName}</div>
      )}
      {isVideo ? (
        <div className="video-thumb-box">
          <video
            ref={(el) => registerVideoRef(it.path, el)}
            src={it.url}
            className="video-thumb"
            preload="metadata"
            onLoadedMetadata={(e) => {
              const v = e.currentTarget;
              try { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); } catch { /* ignore */ }
            }}
            onEnded={() => onEndedVideo(it.path)}
          />
          {!playing && <div className="video-play-badge">▶</div>}
        </div>
      ) : (
        <div className="wavebox">
          <canvas id={`wave-${it.path}`} />
        </div>
      )}
      <div className="meta">
        <span><span className="playdot" /> {fmtSize(it.size)}</span>
        <span>{fmtTime(it.duration)}</span>
      </div>
    </div>
  );
}

export default function App() {
  const [rootDir, setRootDir] = useState("");
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeTab, setActiveTab] = useState(0);
  const [search, setSearch] = useState("");
  const [sortBy, setSortBy] = useState<"name" | "duration">("name");
  const [error, setError] = useState("");
  const [playingPath, setPlayingPath] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; it: Item } | null>(null);
  const [displayNames, setDisplayNames] = useState<Record<string, string>>({});
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [favorites, setFavorites] = useState<Record<string, boolean>>({});
  const [sortFavorites, setSortFavorites] = useState<Record<string, boolean>>({});
  const [editAudioItem, setEditAudioItem] = useState<Item | null>(null);

  const favoriteTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const durCache = useRef<Record<string, number>>({});
  const audioCtxRef = useRef<AudioContext | null>(null);
  // lưu lại dữ liệu sóng đã giải mã theo path, để chuyển tab qua lại không cần giải mã lại từ đầu
  const waveCache = useRef<Record<string, { min: number; max: number }[]>>({});
  const dragged = useRef(false);

  useEffect(() => {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      setRootDir(saved);
      scanRoot(saved);
    }
    try {
      const savedNames = localStorage.getItem(DISPLAY_NAMES_KEY);
      if (savedNames) setDisplayNames(JSON.parse(savedNames));
    } catch { /* dữ liệu hỏng -> bỏ qua, dùng tên gốc */ }
    try {
      const savedFav = localStorage.getItem(FAVORITES_KEY);
      if (savedFav) {
        const parsed = JSON.parse(savedFav);
        setFavorites(parsed);
        setSortFavorites(parsed);
      }
    } catch { /* dữ liệu hỏng -> bỏ qua */ }
    // chỉ chạy một lần lúc khởi động
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scanRoot = async (dir: string) => {
    try {
      setError("");
      const raw = await invoke<FolderTabRaw[]>("scan_root", { dir });
      const nextTabs: Tab[] = raw.map((t) => ({
        label: t.label,
        path: t.path,
        items: t.files.map((f) => ({
          ...f,
          url: convertFileSrc(f.path),
          duration: durCache.current[f.path] ?? null,
          waveDone: false,
        })),
      }));
      setTabs(nextTabs);
      setActiveTab(0);
    } catch (e) {
      setError(String(e));
    }
  };

  const pickRoot = (dir: string) => {
    setRootDir(dir);
    localStorage.setItem(STORAGE_KEY, dir);
    scanRoot(dir);
    setSettingsOpen(false);
  };

  const cur = tabs[activeTab];

  const getDisplayName = (it: Item) => displayNames[it.path] ?? stripExt(it.name);

  const list = useMemo(() => {
    if (!cur) return [] as Item[];
    const q = search.trim().toLowerCase();
    const filtered = cur.items.filter((it) => getDisplayName(it).toLowerCase().includes(q));
    filtered.sort((a, b) => {
      const favA = sortFavorites[a.path] ? 1 : 0;
      const favB = sortFavorites[b.path] ? 1 : 0;
      if (favA !== favB) return favB - favA;
      return sortBy === "duration" ? (a.duration ?? 0) - (b.duration ?? 0) : getDisplayName(a).localeCompare(getDisplayName(b));
    });
    return filtered;
  }, [cur, search, sortBy, displayNames, sortFavorites]);

  const videos = useMemo(() => list.filter((it) => it.kind === "video"), [list]);
  const audios = useMemo(() => list.filter((it) => it.kind === "audio"), [list]);

  // nạp thời lượng từng file (dùng chung audio/video qua thẻ Audio ẩn, chỉ chạy lại khi số tab đổi)
  useEffect(() => {
    tabs.forEach((t) => {
      t.items.forEach((it) => {
        if (it.duration != null) return;
        const a = new Audio();
        a.preload = "metadata";
        a.src = it.url;
        a.addEventListener("loadedmetadata", () => {
          durCache.current[it.path] = a.duration;
          setTabs((all) =>
            all.map((tt) =>
              tt.path === t.path
                ? { ...tt, items: tt.items.map((x) => (x.path === it.path ? { ...x, duration: a.duration } : x)) }
                : tt,
            ),
          );
        });
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs.length, activeTab]);

  const markWaveDone = (path: string) => {
    setTabs((all) => all.map((t) => ({ ...t, items: t.items.map((x) => (x.path === path ? { ...x, waveDone: true } : x)) })));
  };

  const stopCurrent = () => {
    if (!playingPath) return;
    const prevVideo = videoRefs.current.get(playingPath);
    if (prevVideo) prevVideo.pause();
    else audioRef.current?.pause();
  };

  const togglePlay = (it: Item) => {
    if (playingPath === it.path) {
      stopCurrent();
      setPlayingPath(null);
      return;
    }
    stopCurrent();
    if (it.kind === "video") {
      const v = videoRefs.current.get(it.path);
      if (v) {
        v.currentTime = 0;
        v.play().catch(() => setError(`Không phát được: ${it.name}`));
      }
    } else {
      const a = new Audio(it.url);
      a.play().catch(() => setError(`Không phát được: ${it.name}`));
      a.onended = () => setPlayingPath((p) => (p === it.path ? null : p));
      audioRef.current = a;
    }
    setPlayingPath(it.path);
  };

  const onEndedVideo = (path: string) => setPlayingPath((p) => (p === path ? null : p));

  const openContextMenu = (e: React.MouseEvent, it: Item) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, it });
  };

  const revealInExplorer = (it: Item) => {
    setContextMenu(null);
    invoke("reveal_in_explorer", { path: it.path }).catch((err) => setError(String(err)));
  };

  const persistDisplayNames = (next: Record<string, string>) => {
    setDisplayNames(next);
    localStorage.setItem(DISPLAY_NAMES_KEY, JSON.stringify(next));
  };

  const startRename = (it: Item) => {
    setContextMenu(null);
    setEditingPath(it.path);
  };

  const submitRename = (it: Item, value: string) => {
    setEditingPath(null);
    const trimmed = value.trim();
    if (!trimmed || trimmed === stripExt(it.name)) {
      // rỗng hoặc trùng tên gốc -> coi như không đổi, không lưu khóa thừa
      if (displayNames[it.path] === undefined) return;
      const next = { ...displayNames };
      delete next[it.path];
      persistDisplayNames(next);
      return;
    }
    persistDisplayNames({ ...displayNames, [it.path]: trimmed });
  };

  const cancelRename = () => setEditingPath(null);

  const restoreName = (it: Item) => {
    setContextMenu(null);
    if (displayNames[it.path] === undefined) return;
    const next = { ...displayNames };
    delete next[it.path];
    persistDisplayNames(next);
  };

  // đánh dấu yêu thích: viền ô đổi màu ngay, nhưng danh sách chỉ xếp lại sau 1s để không giật khi bấm nhanh
  const toggleFavorite = (it: Item) => {
    setContextMenu(null);
    const next = { ...favorites };
    if (next[it.path]) delete next[it.path];
    else next[it.path] = true;
    setFavorites(next);
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(next));
    clearTimeout(favoriteTimers.current[it.path]);
    favoriteTimers.current[it.path] = setTimeout(() => {
      setSortFavorites((s) => {
        const copy = { ...s };
        if (next[it.path]) copy[it.path] = true;
        else delete copy[it.path];
        return copy;
      });
    }, 1000);
  };

  const openEditAudio = (it: Item) => {
    setContextMenu(null);
    setEditAudioItem(it);
  };

  // sau khi sửa/khôi phục xong: nạp lại thời lượng + waveform, phá cache url để nghe đúng bản mới
  const refreshItem = (path: string) => {
    delete durCache.current[path];
    delete waveCache.current[path];
    const freshUrl = `${convertFileSrc(path)}?v=${Date.now()}`;
    setTabs((all) => all.map((t) => ({
      ...t,
      items: t.items.map((x) => (x.path === path ? { ...x, url: freshUrl, duration: null, waveDone: false } : x)),
    })));
    const a = new Audio();
    a.preload = "metadata";
    a.src = freshUrl;
    a.addEventListener("loadedmetadata", () => {
      durCache.current[path] = a.duration;
      setTabs((all) => all.map((t) => ({
        ...t,
        items: t.items.map((x) => (x.path === path ? { ...x, duration: a.duration } : x)),
      })));
    });
  };

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [contextMenu]);

  const registerVideoRef = (path: string, el: HTMLVideoElement | null) => {
    if (el) videoRefs.current.set(path, el);
    else videoRefs.current.delete(path);
  };

  // kéo thẻ ra ngoài (vào CapCut): chuột di quá vài pixel mới tính là kéo thật sự
  const startMouseDrag = (e: React.MouseEvent, it: Item) => {
    dragged.current = false;
    if (e.button !== 0) return;
    const x0 = e.clientX, y0 = e.clientY;
    const stop = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", stop); };
    const move = (m: MouseEvent) => {
      if (Math.hypot(m.clientX - x0, m.clientY - y0) < 6) return;
      stop();
      dragged.current = true;
      invoke<{ path: string; icon: string }>("media_drag", { path: it.path })
        .then((r) => startDrag({ item: [r.path], icon: r.icon, mode: "copy" }))
        .catch((err) => setError(String(err)));
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", stop);
  };

  // waveform: vẽ khi card lọt vào khung nhìn. Canvas bị tạo mới mỗi lần đổi tab (DOM cũ mất),
  // nên luôn phải quan sát lại — không dựa vào cờ waveDone để bỏ qua, chỉ dùng cache dữ liệu đã giải mã.
  const observeWave = (el: HTMLDivElement | null, it: Item) => {
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          io.disconnect();
          drawWave(it);
        }
      });
    }, { rootMargin: "250px" });
    io.observe(el);
  };

  const paintWave = (ctx: CanvasRenderingContext2D, peaks: { min: number; max: number }[]) => {
    const buckets = peaks.length;
    ctx.clearRect(0, 0, 300, 46);
    ctx.fillStyle = "#3b82f6";
    peaks.forEach((p, i) => {
      const y1 = (1 - (p.max + 1) / 2) * 46;
      const y2 = (1 - (p.min + 1) / 2) * 46;
      ctx.fillRect(i * (300 / buckets), y1, Math.max(1, 300 / buckets - 1), Math.max(1, y2 - y1));
    });
  };

  const drawWave = async (it: Item) => {
    const canvas = document.getElementById(`wave-${it.path}`) as HTMLCanvasElement | null;
    if (!canvas) return;
    canvas.width = 300; canvas.height = 46;
    const ctx = canvas.getContext("2d")!;

    const cached = waveCache.current[it.path];
    if (cached) {
      paintWave(ctx, cached);
      return;
    }

    markWaveDone(it.path);
    try {
      if (!audioCtxRef.current) audioCtxRef.current = new AudioContext();
      const resp = await fetch(it.url);
      const buf = await resp.arrayBuffer();
      const audioBuf = await audioCtxRef.current.decodeAudioData(buf);
      const data = audioBuf.getChannelData(0);
      const buckets = 140;
      const step = Math.floor(data.length / buckets) || 1;
      const peaks: { min: number; max: number }[] = [];
      for (let i = 0; i < buckets; i++) {
        let min = 1, max = -1;
        const start = i * step;
        for (let j = 0; j < step; j++) {
          const v = data[start + j] || 0;
          if (v < min) min = v;
          if (v > max) max = v;
        }
        peaks.push({ min, max });
      }
      waveCache.current[it.path] = peaks;
      paintWave(ctx, peaks);
    } catch {
      // codec không decode được -> để trống, không chặn phát nhạc
    }
  };

  return (
    <>
      <TitleBar onSettings={() => setSettingsOpen(true)} />
      <div className="app-body flex flex-col gap-3 p-4">
        <div className="neu-panel flex items-center gap-3 p-3">
          <input
            className="nb-input flex-1 min-w-0"
            placeholder="Tìm theo tên file..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select className="nb-input nb-select" value={sortBy} onChange={(e) => setSortBy(e.target.value as "name" | "duration")}>
            <option value="name">Sắp xếp: Tên</option>
            <option value="duration">Sắp xếp: Thời lượng</option>
          </select>
          <span className="text-sm text-gray-500 font-mono shrink-0 whitespace-nowrap">{cur ? `${list.length}/${cur.items.length} file` : ""}</span>
        </div>

        {tabs.length > 1 && (
          <div className="tabbar">
            {tabs.map((t, i) => (
              <button key={t.path + i} className={`nb-btn tab-btn ${i === activeTab ? "is-on" : ""}`} onClick={() => setActiveTab(i)}>
                {t.label} <span className="tab-count">{t.items.length}</span>
              </button>
            ))}
          </div>
        )}

        {error && <div className="neu-in p-2 text-sm text-red-600 font-bold">{error}</div>}

        <div className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-4">
          {!rootDir ? (
            <div className="empty-state">
              Chưa chọn thư mục nào.<br />Bấm nút ⚙ Cài đặt ở góc trên để chọn thư mục gốc.
            </div>
          ) : !cur || (videos.length === 0 && audios.length === 0) ? (
            <div className="empty-state">Thư mục này chưa có file audio/video nào.</div>
          ) : (
            <>
              {videos.length > 0 && (
                <section>
                  <h3 className="section-title">🎬 Video · {videos.length}</h3>
                  <div className="grid gap-3 video-grid">
                    {videos.map((it) => (
                      <MediaCard
                        key={it.path}
                        it={it}
                        displayName={getDisplayName(it)}
                        isEditing={editingPath === it.path}
                        isFavorite={!!favorites[it.path]}
                        playingPath={playingPath}
                        onToggle={togglePlay}
                        onDragStart={startMouseDrag}
                        onContextMenu={openContextMenu}
                        onRenameSubmit={submitRename}
                        onRenameCancel={cancelRename}
                        observeWave={observeWave}
                        registerVideoRef={registerVideoRef}
                        onEndedVideo={onEndedVideo}
                        dragged={dragged}
                      />
                    ))}
                  </div>
                </section>
              )}
              {audios.length > 0 && (
                <section>
                  <div className="grid gap-3 audio-grid">
                    {audios.map((it) => (
                      <MediaCard
                        key={it.path}
                        it={it}
                        displayName={getDisplayName(it)}
                        isEditing={editingPath === it.path}
                        isFavorite={!!favorites[it.path]}
                        playingPath={playingPath}
                        onToggle={togglePlay}
                        onDragStart={startMouseDrag}
                        onContextMenu={openContextMenu}
                        onRenameSubmit={submitRename}
                        onRenameCancel={cancelRename}
                        observeWave={observeWave}
                        registerVideoRef={registerVideoRef}
                        onEndedVideo={onEndedVideo}
                        dragged={dragged}
                      />
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>

      {contextMenu && (
        <div
          className="context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button className="context-menu-item" onClick={() => startRename(contextMenu.it)}>
            ✏️ Đổi tên hiển thị
          </button>
          {displayNames[contextMenu.it.path] !== undefined && (
            <button className="context-menu-item" onClick={() => restoreName(contextMenu.it)}>
              ↺ Khôi phục tên gốc
            </button>
          )}
          <button className="context-menu-item" onClick={() => toggleFavorite(contextMenu.it)}>
            {favorites[contextMenu.it.path] ? "💗 Bỏ yêu thích" : "🤍 Đánh dấu yêu thích"}
          </button>
          <button className="context-menu-item" onClick={() => revealInExplorer(contextMenu.it)}>
            📂 Mở vị trí file
          </button>
          {contextMenu.it.kind === "audio" && (
            <button className="context-menu-item" onClick={() => openEditAudio(contextMenu.it)}>
              🎚️ Chỉnh sửa
            </button>
          )}
        </div>
      )}

      {editAudioItem && (
        <AudioEditPopup
          path={editAudioItem.path}
          name={getDisplayName(editAudioItem)}
          url={editAudioItem.url}
          duration={editAudioItem.duration}
          onClose={() => setEditAudioItem(null)}
          onSaved={() => refreshItem(editAudioItem.path)}
        />
      )}

      {settingsOpen && (
        <SettingsPanel
          rootDir={rootDir}
          onPick={pickRoot}
          onClose={() => setSettingsOpen(false)}
          onRescan={() => rootDir && scanRoot(rootDir)}
        />
      )}
    </>
  );
}
