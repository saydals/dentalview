import { useState } from 'react';
import type { FolderEntry } from '../lib/media';

interface Props {
  folders: FolderEntry[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onDropFile?: (targetFolderId: string, index: number) => void;
}

export default function FolderPane({ folders, selectedId, onSelect, onDropFile }: Props) {
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  return (
    <aside className="w-60 shrink-0 bg-slate-900/60 border-r border-slate-700 flex flex-col">
      <div className="px-4 py-3 text-lg uppercase tracking-wider text-slate-400 border-b border-slate-800">
        Folders
      </div>
      <ul className="flex-1 overflow-y-auto py-1">
        {folders.length === 0 && <li className="px-4 py-3 text-sm text-slate-500">폴더가 없습니다</li>}
        {folders.map((f) => {
          const active = f.id === selectedId;
          return (
            <li key={f.id}>
              <button
                onClick={() => onSelect(f.id)}
                onDragOver={(e) => {
                  if (!onDropFile) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  setDragOverId(f.id);
                }}
                onDragLeave={() => setDragOverId((cur) => (cur === f.id ? null : cur))}
                onDrop={(e) => {
                  if (!onDropFile) return;
                  e.preventDefault();
                  setDragOverId(null);
                  const idx = Number(e.dataTransfer.getData('text/plain'));
                  if (!Number.isNaN(idx)) onDropFile(f.id, idx);
                }}
                title={f.name}
                className={`w-full flex items-center gap-2 px-4 py-2.5 text-left text-xl border-l-4 transition-colors ${
                  active
                    ? 'bg-cyan-600/20 border-cyan-400 text-white'
                    : 'border-transparent text-slate-300 hover:bg-slate-800'
                } ${dragOverId === f.id ? 'ring-2 ring-cyan-400' : ''}`}
              >
                <svg
                  className={`w-6 h-6 shrink-0 ${active ? 'text-cyan-300' : 'text-slate-500'}`}
                  viewBox="0 0 24 24"
                  fill="currentColor"
                >
                  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
                </svg>
                <span className="truncate">{f.name}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
