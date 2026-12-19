import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

interface Props {
  path: string;
  name: string;
  url: string;
  duration: number | null;
  onClose: () => void;
  onSaved: () => void;
}

function fmt(sec: number) {
  if (isNaN(sec) || sec < 0) return "0:00";
  const m = Math.floor(sec / 60), s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function AudioEditPopup({ path, name, url, duration, onClose, onSaved }: Props) {
  const total = duration && duration > 0 ? duration : 0;
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(total);
  const [volume, setVolume] = useState(1);
  const [hasBackup, setHasBackup] = useState(false);
  const [busy, setBusy] = useState<"" | "save" | "restore">("");
  const [error, setError] = useState("");

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    setEnd(total);
  }, [total]);

  useEffect(() => {
    invoke<boolean>("has_backup", { path }).then(setHasBackup).catch(() => setHasBackup(false));
    // chỉ kiểm tra 1 lần lúc mở popup
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path]);

  // vẽ waveform lớn để xem tổng quan trước khi chọn khoảng cắt
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const ctx2 = new AudioContext();
        const resp = await fetch(url);
        const buf = await resp.arrayBuffer();
        const audioBuf = await ctx2.decodeAudioData(buf);
        if (cancelled) return;
        const data = audioBuf.getChannelData(0);
        const canvas = canvasRef.current;
        if (!canvas) return;
        const w = canvas.width, h = canvas.height;
        const ctx = canvas.getContext("2d")!;
        const buckets = w;
        const step = Math.floor(data.length / buckets) || 1;
        ctx.clearRect(0, 0, w, h);
        ctx.fillStyle = "#3b82f6";
        for (let i = 0; i < buckets; i++) {
          let min = 1, max = -1;
          const s0 = i * step;
          for (let j = 0; j < step; j++) {
            const v = data[s0 + j] || 0;
            if (v < min) min = v;
            if (v > max) max = v;
          }
          const y1 = (1 - (max + 1) / 2) * h;
          const y2 = (1 - (min + 1) / 2) * h;
          ctx.fillRect(i, y1, 1, Math.max(1, y2 - y1));
        }
      } catch {
        // codec không decode được -> bỏ qua, vẫn cho cắt/chỉnh bằng số giây
      }
    })();
    return () => { cancelled = true; };
  }, [url]);

  const playPreview = () => {
    const a = audioRef.current;
    if (!a) return;
    a.currentTime = start;
    a.play().catch(() => setError("Không nghe thử được"));
    const stopAtEnd = () => {
      if (a.currentTime >= end) {
        a.pause();
        a.removeEventListener("timeupdate", stopAtEnd);
      }
    };
    a.addEventListener("timeupdate", stopAtEnd);
  };

  const save = async () => {
    setError("");
    setBusy("save");
    try {
      await invoke("edit_audio", { path, startSec: start, endSec: end, volume });
      onSaved();
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  const restore = async () => {
    setError("");
    setBusy("restore");
    try {
      await invoke("restore_original", { path });
      onSaved();
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="neu-panel modal-box edit-audio-box" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-base font-black m-0 truncate" title={name}>🎚️ Chỉnh sửa: {name}</h2>
          <button className="nb-btn" onClick={onClose}>Đóng</button>
        </div>

        <canvas ref={canvasRef} width={440} height={80} className="edit-wave-canvas" />
        <audio ref={audioRef} src={url} />

        <div className="edit-row">
          <label className="text-sm font-bold text-gray-600">Bắt đầu: {fmt(start)}</label>
          <input
            type="range" min={0} max={total} step={0.1} value={start}
            onChange={(e) => setStart(Math.min(Number(e.target.value), end - 0.1))}
            className="edit-range"
          />
        </div>
        <div className="edit-row">
          <label className="text-sm font-bold text-gray-600">Kết thúc: {fmt(end)}</label>
          <input
            type="range" min={0} max={total} step={0.1} value={end}
            onChange={(e) => setEnd(Math.max(Number(e.target.value), start + 0.1))}
            className="edit-range"
          />
        </div>
        <div className="edit-row">
          <label className="text-sm font-bold text-gray-600">Âm lượng: {Math.round(volume * 100)}%</label>
          <input
            type="range" min={0} max={3} step={0.05} value={volume}
            onChange={(e) => setVolume(Number(e.target.value))}
            className="edit-range"
          />
        </div>

        <button className="nb-btn bg-white mt-2" onClick={playPreview}>▶ Nghe thử đoạn đã chọn</button>

        {error && <div className="neu-in p-2 text-sm text-red-600 font-bold mt-3">{error}</div>}

        <p className="text-xs text-gray-500 mt-3 leading-relaxed">
          Bấm Lưu sẽ ghi đè file gốc. File gốc đã được (hoặc sẽ được) sao lưu tự động trong dữ liệu app,
          nên có thể khôi phục lại bất cứ lúc nào bằng nút Khôi phục.
        </p>

        <div className="flex gap-2 mt-3">
          <button className="nb-btn bg-sky flex-1" onClick={save} disabled={busy !== ""}>
            {busy === "save" ? "Đang lưu..." : "💾 Lưu (ghi đè)"}
          </button>
          {hasBackup && (
            <button className="nb-btn bg-white" onClick={restore} disabled={busy !== ""}>
              {busy === "restore" ? "Đang khôi phục..." : "↺ Khôi phục gốc"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
