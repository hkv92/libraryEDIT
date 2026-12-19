import { open } from "@tauri-apps/plugin-dialog";

export default function SettingsPanel({
  rootDir,
  onPick,
  onClose,
  onRescan,
}: {
  rootDir: string;
  onPick: (dir: string) => void;
  onClose: () => void;
  onRescan: () => void;
}) {
  const pick = async () => {
    const picked = await open({ directory: true, title: "Chọn thư mục gốc chứa audio/video" });
    if (picked && !Array.isArray(picked)) onPick(picked);
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="neu-panel modal-box" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-base font-black m-0">Cài đặt</h2>
          <button className="nb-btn" onClick={onClose}>Đóng</button>
        </div>

        <label className="text-sm font-bold text-gray-600">Thư mục gốc</label>
        <div className="flex gap-2 mt-1">
          <input className="nb-input flex-1" value={rootDir} readOnly placeholder="Chưa chọn thư mục..." />
          <button className="nb-btn bg-sky" onClick={pick}>Chọn thư mục</button>
        </div>

        {rootDir && (
          <button className="nb-btn bg-white mt-3" onClick={onRescan}>🔄 Quét lại</button>
        )}

        <p className="text-xs text-gray-500 mt-4 leading-relaxed">
          Nếu thư mục gốc có thư mục con, mỗi thư mục con sẽ thành một tab riêng, chứa mọi file audio
          và video bên trong nó (kể cả nằm trong thư mục con sâu hơn). Nếu không có thư mục con, toàn bộ
          file trong thư mục gốc sẽ hiện trong một tab duy nhất.
        </p>
      </div>
    </div>
  );
}
