import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import WaveSurfer from "wavesurfer.js";
import RegionsPlugin from "wavesurfer.js/dist/plugins/regions.esm.js";
import type { Region } from "wavesurfer.js/dist/plugins/regions.js";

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
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(duration && duration > 0 ? duration : 0);
  const [total, setTotal] = useState(duration && duration > 0 ? duration : 0);
  const [volume, setVolume] = useState(1);
  const [hasBackup, setHasBackup] = useState(false);
  const [busy, setBusy] = useState<"" | "save">("");
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  // "Khôi phục gốc" không ghi đè ổ đĩa ngay — chỉ đưa thanh sóng về trạng thái gốc (không cắt, 100%)
  // và bật nút Lưu; việc thật sự ghi đè (restore_original) chỉ chạy khi bấm Lưu, đúng tinh thần
  // "mọi thay đổi chỉ áp dụng khi bấm Lưu" đã áp dụng cho phần cắt/âm lượng.
  const [pendingRestore, setPendingRestore] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WaveSurfer | null>(null);
  const regionRef = useRef<Region | null>(null);

  useEffect(() => {
    invoke<boolean>("has_backup", { path }).then(setHasBackup).catch(() => setHasBackup(false));
  }, [path]);

  // Khởi tạo wavesurfer (backend WebAudio) + plugin Regions mỗi khi đổi file/url (kể cả sau khi Lưu
  // hoặc Khôi phục khiến App.tsx nạp lại url mới có cache-bust). Backend WebAudio tự fetch +
  // decodeAudioData vào bộ nhớ (không gán qua thẻ <audio src> của Tauri), nên chỉnh âm lượng qua
  // GainNode nghe được ngay lập tức, không bị trình duyệt câm tiếng vì CORS như cách làm trước đây,
  // và không bị giới hạn 100% như thẻ <audio> thường — tăng âm lượng nghe thử đúng luôn, không cần
  // render bản nháp qua ffmpeg nữa.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    setReady(false);
    setError("");
    setPendingRestore(false);

    const regions = RegionsPlugin.create();
    const ws = WaveSurfer.create({
      container,
      height: 80,
      waveColor: "#3b82f6",
      progressColor: "#2563eb",
      cursorColor: "#ef4444",
      cursorWidth: 2,
      url,
      backend: "WebAudio",
      plugins: [regions],
    });
    wsRef.current = ws;

    ws.on("ready", (dur) => {
      setTotal(dur);
      setStart(0);
      setEnd(dur);
      setVolume(1);
      ws.setVolume(1);
      regions.clearRegions();
      regionRef.current = regions.addRegion({
        start: 0,
        end: dur,
        drag: false,
        resize: true,
        minLength: 0.1,
        color: "rgba(59, 130, 246, 0.15)",
      });
      setReady(true);
    });

    // cập nhật số liệu hiển thị ngay trong lúc kéo (không có gì nặng phía sau để phải debounce —
    // khác với bản cũ phải chờ ffmpeg render, ở đây chỉ đổi state hiển thị)
    regions.on("region-update", (region) => {
      setStart(region.start);
      setEnd(region.end);
    });

    ws.on("error", (e) => setError(String(e)));

    return () => {
      ws.destroy();
      wsRef.current = null;
      regionRef.current = null;
    };
  }, [url]);

  const changeVolume = (v: number) => {
    const clamped = Math.min(3, Math.max(0, v));
    setVolume(clamped);
    wsRef.current?.setVolume(clamped);
  };

  // Nghe thử đúng đoạn [start, end] của vùng đang chọn, tự dừng ở cuối — do chính wavesurfer quản lý
  const playPreview = () => {
    regionRef.current?.play(true);
  };

  // Lưu không đóng popup: file đã có backup rồi, nên có thể tiếp tục chỉnh ngay trên bản mới.
  // Nếu trước đó đã bấm "Khôi phục gốc" (pendingRestore), áp dụng khôi phục TRƯỚC, rồi mới áp thêm
  // cắt/âm lượng nếu có (vd khôi phục xong lại chỉnh tiếp trước khi bấm Lưu).
  // url mới (cache-busted) sẽ đến qua prop sau khi App.tsx refresh, effect [url] tự nạp lại + reset vùng chọn.
  const save = async () => {
    setError("");
    setBusy("save");
    try {
      if (pendingRestore) {
        await invoke("restore_original", { path });
      }
      const cropOrVolumeChanged = start > 0.05 || (total > 0 && end < total - 0.05) || Math.abs(volume - 1) > 0.01;
      if (cropOrVolumeChanged) {
        await invoke("edit_audio", { path, startSec: start, endSec: end, volume });
      }
      onSaved();
      setHasBackup(true);
      setPendingRestore(false);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  };

  // Chỉ "đánh dấu" muốn khôi phục + đưa thanh sóng về trạng thái gốc (không cắt, 100%) ngay trong
  // popup — KHÔNG ghi đè ổ đĩa. Việc khôi phục thật sự chỉ chạy khi bấm Lưu.
  const restore = () => {
    if (busy !== "" || !hasBackup) return;
    setError("");
    setPendingRestore(true);
    setStart(0);
    setEnd(total);
    changeVolume(1);
    regionRef.current?.setOptions({ start: 0, end: total });
  };

  // chỉ cho Lưu khi thực sự có thay đổi so với file gốc (đã cắt bớt đầu/cuối, đổi âm lượng, hoặc
  // vừa bấm "Khôi phục gốc" đang chờ áp dụng)
  const hasEdit = pendingRestore || start > 0.05 || (total > 0 && end < total - 0.05) || Math.abs(volume - 1) > 0.01;

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="neu-panel modal-box edit-audio-box" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-base font-black m-0 truncate" title={name}>🎚️ Chỉnh sửa: {name}</h2>
          <button className="nb-btn" onClick={onClose}>Đóng</button>
        </div>

        <div ref={containerRef} className="edit-wave-canvas" />

        <div className="flex justify-between text-sm font-bold text-gray-600 mb-2 mt-2">
          <span>Bắt đầu: {fmt(start)}</span>
          <span>Đã chọn: {fmt(Math.max(0, end - start))}</span>
          <span>Kết thúc: {fmt(end)}</span>
        </div>

        <div className="edit-row">
          <label className="text-sm font-bold text-gray-600 mb-1 block">Âm lượng</label>
          <div className="flex items-center gap-2">
            <input
              type="range" min={0} max={300} step={25} value={Math.round(volume * 100)}
              onChange={(e) => changeVolume(Number(e.target.value) / 100)}
              className="edit-range flex-1"
            />
            <div className="flex items-center gap-1">
              <input
                type="number" min={0} max={300} step={5}
                value={Math.round(volume * 100)}
                onChange={(e) => changeVolume(Number(e.target.value) / 100)}
                className="nb-input edit-volume-input"
              />
              <span className="text-sm font-bold text-gray-600">%</span>
            </div>
          </div>
        </div>

        {error && <div className="neu-in p-2 text-sm text-red-600 font-bold mt-3">{error}</div>}

        <p className="text-xs text-gray-500 mt-3 leading-relaxed">
          Kéo 2 đầu vùng xanh trên sóng để cắt đoạn. Bấm Lưu sẽ ghi đè file gốc — file đã (hoặc sẽ)
          được sao lưu tự động trong dữ liệu app, nên có thể khôi phục lại bất cứ lúc nào.
        </p>

        <div className="flex gap-2 mt-3">
          {hasBackup && (
            <button className="nb-btn bg-white" onClick={restore} disabled={busy !== ""}>
              ↺ Khôi phục gốc
            </button>
          )}
          <button className="nb-btn edit-icon-btn flex-1" onClick={playPreview} disabled={!ready} title="Nghe thử đoạn đã chọn">▶ Chạy</button>
          <button className="nb-btn bg-sky edit-icon-btn flex-1" onClick={save} disabled={busy !== "" || !hasEdit} title="Lưu (ghi đè)">
            {busy === "save" ? "⏳ Lưu" : "💾 Lưu"}
          </button>
        </div>
      </div>
    </div>
  );
}
