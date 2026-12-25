import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import TitleBar from "./TitleBar";
import SettingsPanel from "./SettingsPanel";
import AudioEditPopup from "./AudioEditPopup";

interface MediaFileRaw { name: string; path: string; size: number; created: number; kind: "audio" | "video" }
interface FolderTabRaw { label: string; path: string; files: MediaFileRaw[] }
interface Item extends MediaFileRaw {
  url: string;
  duration: number | null;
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
  observeWave: (el: HTMLCanvasElement | null, path: string, url: string) => void;
  registerVideoRef: (path: string, el: HTMLVideoElement | null) => void;
  onEndedVideo: (path: string) => void;
  dragged: React.MutableRefObject<boolean>;
}) {
  const isVideo = it.kind === "video";
  const playing = playingPath === it.path;
  // hàm ổn định theo path/url để React không gỡ rồi gắn lại bộ theo dõi sóng mỗi lần giao diện vẽ lại
  const waveRef = useCallback((el: HTMLCanvasElement | null) => {
    observeWave(el, it.path, it.url);
  }, [observeWave, it.path, it.url]);
  return (
    <div
      className={`neu-card ${playing ? "playing" : ""} ${isVideo ? "video-card" : ""} ${isFavorite ? "is-fav" : ""}`}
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
          <canvas key={it.url} ref={waveRef} id={`wave-${it.path}`} />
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
  const [sortBy, setSortBy] = useState<"name" | "created">("name");
  const [error, setError] = useState("");
  const [playingPath, setPlayingPath] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; it: Item } | null>(null);
  const [displayNames, setDisplayNames] = useState<Record<string, string>>({});
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [favorites, setFavorites] = useState<Record<string, boolean>>({});
  const [sortFavorites, setSortFavorites] = useState<Record<string, boolean>>({});
  const [editAudioItem, setEditAudioItem] = useState<Item | null>(null);
  const [addingTab, setAddingTab] = useState(false);
  const [newTabName, setNewTabName] = useState("");
  const [dropHoverTab, setDropHoverTab] = useState<number | null>(null);
  const [dragPreviewItem, setDragPreviewItem] = useState<Item | null>(null);

  const favoriteTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoRefs = useRef<Map<string, HTMLVideoElement>>(new Map());
  const durCache = useRef<Record<string, number>>({});
  const audioCtxRef = useRef<AudioContext | null>(null);
  // lưu lại dữ liệu sóng đã giải mã theo path, để chuyển tab qua lại không cần giải mã lại từ đầu
  const waveCache = useRef<Record<string, { min: number; max: number }[]>>({});
  // hàng đợi vẽ sóng: chỉ xử lý vài file một lúc để không đơ giao diện lúc mở app / thêm file mới
  const waveQueue = useRef<{ path: string; url: string; canvas: HTMLCanvasElement }[]>([]);
  const waveRunning = useRef(0);
  const waveObserved = useRef<WeakSet<HTMLCanvasElement>>(new WeakSet());
  // hàng đợi dò thời lượng: giới hạn số file đọc cùng lúc
  const durPending = useRef(new Set<string>());
  const durQueue = useRef<Item[]>([]);
  const durRunning = useRef(0);
  const dragged = useRef(false);
  const dragPreviewRef = useRef<HTMLDivElement | null>(null);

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
        })),
      }));
      setTabs(nextTabs);
      const mainIdx = nextTabs.findIndex((t) => t.label === "Chính");
      setActiveTab(mainIdx >= 0 ? mainIdx : 0);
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

  // nút "+" trong thanh tab: tạo thư mục con mới ngay trong thư mục gốc rồi quét lại để tab mới xuất hiện
  const createTab = async () => {
    const name = newTabName.trim();
    setAddingTab(false);
    setNewTabName("");
    if (!name || !rootDir) return;
    try {
      await invoke("create_subfolder", { root: rootDir, name });
      scanRoot(rootDir);
    } catch (e) {
      setError(String(e));
    }
  };

  // kéo thẻ file thả vào 1 tab: di chuyển file thật trên ổ đĩa sang đúng thư mục của tab đó
  const moveItemToTab = async (it: Item, targetIndex: number) => {
    const target = tabs[targetIndex];
    if (!target || target.path === cur?.path) return;
    try {
      const newPath = await invoke<string>("move_to_folder", { path: it.path, targetDir: target.path });
      if (newPath === it.path) return;
      if (durCache.current[it.path] != null) {
        durCache.current[newPath] = durCache.current[it.path];
        delete durCache.current[it.path];
      }
      if (waveCache.current[it.path]) {
        waveCache.current[newPath] = waveCache.current[it.path];
        delete waveCache.current[it.path];
      }
      if (displayNames[it.path] !== undefined) {
        const nextNames = { ...displayNames };
        nextNames[newPath] = nextNames[it.path];
        delete nextNames[it.path];
        persistDisplayNames(nextNames);
      }
      if (favorites[it.path]) {
        const nextFav = { ...favorites };
        nextFav[newPath] = true;
        delete nextFav[it.path];
        setFavorites(nextFav);
        localStorage.setItem(FAVORITES_KEY, JSON.stringify(nextFav));
        setSortFavorites((s) => {
          if (!s[it.path]) return s;
          const copy = { ...s };
          copy[newPath] = true;
          delete copy[it.path];
          return copy;
        });
      }
      const movedItem: Item = { ...it, path: newPath, url: convertFileSrc(newPath) };
      setTabs((all) => all.map((t, i) => (
        i === targetIndex
          ? { ...t, items: [...t.items, movedItem] }
          : { ...t, items: t.items.filter((x) => x.path !== it.path) }
      )));
    } catch (err) {
      setError(String(err));
    }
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
      if (sortBy === "created") return (b.created ?? 0) - (a.created ?? 0);
      return getDisplayName(a).localeCompare(getDisplayName(b));
    });
    return filtered;
  }, [cur, search, sortBy, displayNames, sortFavorites]);

  const videos = useMemo(() => list.filter((it) => it.kind === "video"), [list]);
  const audios = useMemo(() => list.filter((it) => it.kind === "audio"), [list]);

  // nạp thời lượng từng file, tối đa 3 file cùng lúc để không đơ khi mở app / thêm file mới
  useEffect(() => {
    const fresh = new Set(durQueue.current.map((x) => x.path));
    tabs.forEach((t) => t.items.forEach((it) => {
      if (it.duration != null || durPending.current.has(it.path) || fresh.has(it.path)) return;
      durPending.current.add(it.path);
      durQueue.current.push(it);
    }));
    pumpDur();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs]);

  function pumpDur() {
    while (durRunning.current < 3 && durQueue.current.length > 0) {
      const it = durQueue.current.shift()!;
      durRunning.current++;
      const a = new Audio();
      a.preload = "metadata";
      const finish = () => {
        durRunning.current--;
        durPending.current.delete(it.path);
        a.removeAttribute("src");
        pumpDur();
      };
      a.addEventListener("loadedmetadata", () => {
        if (isFinite(a.duration)) {
          durCache.current[it.path] = a.duration;
          setTabs((all) => all.map((t) => {
            if (!t.items.some((x) => x.path === it.path)) return t;
            return { ...t, items: t.items.map((x) => (x.path === it.path ? { ...x, duration: a.duration } : x)) };
          }));
        }
        finish();
      }, { once: true });
      a.addEventListener("error", finish, { once: true });
      a.src = it.url;
    }
  }

  const stopCurrent = () => {
    if (!playingPath) return;
    const prevVideo = videoRefs.current.get(playingPath);
    if (prevVideo) prevVideo.pause();
    else if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute("src");
      audioRef.current.load();
    }
  };

  // dùng chung 1 trình phát duy nhất cho mọi file audio; mỗi lần bấm lại tăng số thứ tự để bỏ qua
  // kết quả của lần phát cũ (không báo lỗi oan khi bấm nhanh, không mở nhiều kết nối cùng lúc)
  const playSeq = useRef(0);
  const togglePlay = (it: Item) => {
    if (playingPath === it.path) {
      playSeq.current++;
      stopCurrent();
      setPlayingPath(null);
      return;
    }
    playSeq.current++;
    const seq = playSeq.current;
    stopCurrent();
    if (it.kind === "video") {
      const v = videoRefs.current.get(it.path);
      if (v) {
        v.currentTime = 0;
        v.play().catch(() => {
          if (seq === playSeq.current) setError(`Không phát được: ${it.name}`);
        });
      }
    } else {
      if (!audioRef.current) {
        audioRef.current = new Audio();
        audioRef.current.addEventListener("ended", () => setPlayingPath(null));
      }
      const a = audioRef.current;
      a.onended = () => setPlayingPath((p) => (p === it.path ? null : p));
      a.src = it.url;
      a.currentTime = 0;
      setError("");
      a.play().then(() => {
        // lỗi cũ (nếu có) đã được xoá khi phát thành công
      }).catch((err: unknown) => {
        // bị lần bấm sau cắt ngang hoặc bị dừng chủ động -> bỏ qua, không báo lỗi
        const name = (err as { name?: string })?.name;
        if (seq !== playSeq.current || name === "AbortError") return;
        setError(`Không phát được: ${it.name}`);
      });
    }
    setPlayingPath(it.path);
  };

  const onEndedVideo = (path: string) => setPlayingPath((p) => (p === path ? null : p));

  // cửa sổ app khác lên trên (mất focus, ví dụ thả file vào CapCut) -> dừng hẳn, bấm lại sẽ phát từ đầu
  useEffect(() => {
    if (!playingPath) return;
    const onBlur = () => {
      playSeq.current++;
      stopCurrent();
      setPlayingPath(null);
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playingPath]);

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

  // xoá file gốc trên ổ đĩa (đưa vào Thùng rác, khôi phục được) rồi gỡ khỏi danh sách đang hiển thị
  const deleteOriginal = async (it: Item) => {
    setContextMenu(null);
    if (playingPath === it.path) {
      // tự app đang mở để xem trước cũng giữ file -> dừng trước để không tự khoá file của chính mình
      stopCurrent();
      setPlayingPath(null);
    }
    try {
      await invoke("delete_to_recycle_bin", { path: it.path });
      setTabs((all) => all.map((t) => ({ ...t, items: t.items.filter((x) => x.path !== it.path) })));
    } catch (err) {
      setError(String(err));
    }
  };

  // sau khi sửa/khôi phục xong: nạp lại thời lượng + waveform, phá cache url để nghe đúng bản mới.
  // Nếu đúng file đang mở trong popup chỉnh sửa, cập nhật luôn popup đó (không đóng popup sau khi lưu).
  const refreshItem = (path: string) => {
    delete durCache.current[path];
    delete waveCache.current[path];
    const freshUrl = `${convertFileSrc(path)}?v=${Date.now()}`;
    setTabs((all) => all.map((t) => ({
      ...t,
      items: t.items.map((x) => (x.path === path ? { ...x, url: freshUrl, duration: null } : x)),
    })));
    setEditAudioItem((prev) => (prev && prev.path === path ? { ...prev, url: freshUrl, duration: null } : prev));
    const a = new Audio();
    a.preload = "metadata";
    a.src = freshUrl;
    a.addEventListener("loadedmetadata", () => {
      durCache.current[path] = a.duration;
      setTabs((all) => all.map((t) => ({
        ...t,
        items: t.items.map((x) => (x.path === path ? { ...x, duration: a.duration } : x)),
      })));
      setEditAudioItem((prev) => (prev && prev.path === path ? { ...prev, duration: a.duration } : prev));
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

  // kéo thẻ file: nếu rê chuột đang ở trên 1 tab thì thả ra sẽ di chuyển file sang thư mục của tab đó;
  // chỉ khởi động kéo ra ngoài app (vào CapCut) khi con trỏ thực sự rời khỏi cửa sổ app — nếu khởi
  // động ngay sau vài pixel như trước, nó khoá chế độ "kéo ra ngoài" trước khi con trỏ kịp tới thanh
  // tab (vốn xa hơn 6px), khiến thả vào tab không còn tác dụng.
  const startMouseDrag = (e: React.MouseEvent, it: Item) => {
    dragged.current = false;
    if (e.button !== 0) return;
    const x0 = e.clientX, y0 = e.clientY;
    let osDragStarted = false;
    let previewShown = false;
    let hoverIdx: number | null = null;

    const findTabIndex = (x: number, y: number): number | null => {
      const el = document.elementFromPoint(x, y)?.closest("[data-tab-index]") as HTMLElement | null;
      if (!el) return null;
      const idx = Number(el.dataset.tabIndex);
      return Number.isNaN(idx) ? null : idx;
    };
    const stop = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    const move = (m: MouseEvent) => {
      if (osDragStarted) return;
      const movedEnough = Math.hypot(m.clientX - x0, m.clientY - y0) >= 4;
      // hiện thumbnail nhỏ bám theo chuột khi đang kéo trong app, để biết đang cầm file nào
      if (movedEnough) {
        if (!previewShown) { previewShown = true; setDragPreviewItem(it); }
        const el = dragPreviewRef.current;
        if (el) { el.style.left = `${m.clientX + 14}px`; el.style.top = `${m.clientY + 14}px`; }
      }
      const overTab = findTabIndex(m.clientX, m.clientY);
      hoverIdx = overTab;
      setDropHoverTab(overTab);
      if (overTab != null) {
        dragged.current = true;
        return;
      }
      if (movedEnough) dragged.current = true;
      const outsideWindow = m.clientX < 0 || m.clientY < 0 || m.clientX > window.innerWidth || m.clientY > window.innerHeight;
      if (!outsideWindow) return;
      osDragStarted = true;
      dragged.current = true;
      setDragPreviewItem(null);
      invoke<{ path: string; icon: string }>("media_drag", { path: it.path })
        .then((r) => startDrag({ item: [r.path], icon: r.icon, mode: "copy" }))
        .catch((err) => setError(String(err)));
    };
    const up = () => {
      stop();
      setDropHoverTab(null);
      setDragPreviewItem(null);
      if (hoverIdx != null) moveItemToTab(it, hoverIdx);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  // waveform: chỉ gắn bộ theo dõi 1 lần cho mỗi canvas; khi lọt vào khung nhìn thì đưa vào hàng đợi
  // (tối đa 2 file giải mã cùng lúc) để không đơ giao diện lúc mở app / thêm file mới.
  const observeWave = useCallback((el: HTMLCanvasElement | null, path: string, url: string) => {
    if (!el || waveObserved.current.has(el)) return;
    waveObserved.current.add(el);
    if (waveCache.current[path]) {
      paintWave(el, waveCache.current[path]);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          io.disconnect();
          enqueueWave(el, path, url);
        }
      });
    }, { rootMargin: "250px" });
    io.observe(el);
  }, []);

  const paintWave = (canvas: HTMLCanvasElement, peaks: { min: number; max: number }[]) => {
    canvas.width = 300; canvas.height = 46;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const buckets = peaks.length;
    ctx.clearRect(0, 0, 300, 46);
    ctx.fillStyle = "#3b82f6";
    peaks.forEach((p, i) => {
      const y1 = (1 - (p.max + 1) / 2) * 46;
      const y2 = (1 - (p.min + 1) / 2) * 46;
      ctx.fillRect(i * (300 / buckets), y1, Math.max(1, 300 / buckets - 1), Math.max(1, y2 - y1));
    });
  };

  const enqueueWave = (canvas: HTMLCanvasElement, path: string, url: string) => {
    waveQueue.current.push({ path, url, canvas });
    pumpWave();
  };

  function pumpWave() {
    while (waveRunning.current < 2 && waveQueue.current.length > 0) {
      const job = waveQueue.current.shift()!;
      if (!job.canvas.isConnected) continue;
      waveRunning.current++;
      decodeWave(job.path, job.url).then((peaks) => {
        waveRunning.current--;
        if (peaks && job.canvas.isConnected) paintWave(job.canvas, peaks);
        pumpWave();
      });
    }
  }

  const decodeWave = async (path: string, url: string): Promise<{ min: number; max: number }[] | null> => {
    const cached = waveCache.current[path];
    if (cached) return cached;
    try {
      if (!audioCtxRef.current) audioCtxRef.current = new AudioContext();
      const resp = await fetch(url);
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
      waveCache.current[path] = peaks;
      return peaks;
    } catch {
      // codec không decode được -> để trống, không chặn phát nhạc
      return null;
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
          <select className="nb-input nb-select" value={sortBy} onChange={(e) => setSortBy(e.target.value as "name" | "created")}>
            <option value="name">Sắp xếp: Tên</option>
            <option value="created">Sắp xếp: Ngày tạo</option>
          </select>
          <span className="text-sm text-gray-500 font-mono shrink-0 whitespace-nowrap">{cur ? `${list.length}/${cur.items.length} file` : ""}</span>
          <button
            className="neu-icon shrink-0"
            title="Làm mới (quét lại file trong thư mục)"
            onClick={() => rootDir && scanRoot(rootDir)}
          >
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <path d="M21 3v6h-6" />
            </svg>
          </button>
        </div>

        {rootDir && (
          <div className="tabbar">
            {tabs.map((t, i) => (
              <button
                key={t.path + i}
                data-tab-index={i}
                className={`nb-btn tab-btn ${i === activeTab ? "is-on" : ""} ${dropHoverTab === i ? "drop-hover" : ""}`}
                onClick={() => setActiveTab(i)}
              >
                {t.label} <span className="tab-count">{t.items.length}</span>
              </button>
            ))}
            {addingTab ? (
              <input
                className="nb-input tab-new-input"
                autoFocus
                placeholder="Tên thư mục..."
                value={newTabName}
                onChange={(e) => setNewTabName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") createTab();
                  else if (e.key === "Escape") { setAddingTab(false); setNewTabName(""); }
                }}
                onBlur={createTab}
              />
            ) : (
              <button className="nb-btn tab-btn tab-add-btn" onClick={() => setAddingTab(true)} title="Thêm thư mục mới">
                +
              </button>
            )}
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
          {contextMenu.it.kind === "audio" && (
            <button className="context-menu-item" onClick={() => openEditAudio(contextMenu.it)}>
              🎚️ Chỉnh sửa
            </button>
          )}
          <button className="context-menu-item" onClick={() => revealInExplorer(contextMenu.it)}>
            📂 Mở vị trí file
          </button>
          <button className="context-menu-item" onClick={() => deleteOriginal(contextMenu.it)}>
            🗑️ Xóa file gốc
          </button>
        </div>
      )}

      {dragPreviewItem && (
        <div ref={dragPreviewRef} className="drag-ghost">
          {dragPreviewItem.kind === "video" ? "🎬" : "🎵"} {getDisplayName(dragPreviewItem)}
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
