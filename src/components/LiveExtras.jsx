import { useState, useEffect } from 'react';
import { Share2, Check, Moon, History, X } from 'lucide-react';
import { radio } from '../audio/RadioEngine';

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
}

export default function LiveExtras({ track, isPlaying, accent = 'blue', stationName = 'SERGRadio', stationUrl = 'https://yepzhi.com/SERGRadio/', onAutoSleep }) {
  const [elapsed, setElapsed] = useState(0);
  const [sleepEndMs, setSleepEndMs] = useState(null);
  const [sleepLeftSec, setSleepLeftSec] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const [copied, setCopied] = useState(false);

  const isBlue = accent === 'blue';
  const barGradient = isBlue
    ? 'from-blue-500 via-cyan-400 to-blue-400'
    : 'from-red-500 via-rose-400 to-amber-400';
  const activeColor = isBlue ? 'text-blue-400 border-blue-500/40 bg-blue-500/10' : 'text-red-400 border-red-500/40 bg-red-500/10';

  useEffect(() => {
    if (!track || !track.duration || !track.started_at) return;
    const tick = () => {
      const nowSec = Date.now() / 1000;
      setElapsed(Math.min(track.duration, Math.max(0, nowSec - track.started_at)));
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [track]);

  useEffect(() => {
    if (!sleepEndMs) { setSleepLeftSec(0); return; }
    const tick = () => {
      const left = Math.max(0, Math.ceil((sleepEndMs - Date.now()) / 1000));
      setSleepLeftSec(left);
      if (left <= 0) {
        setSleepEndMs(null);
        radio.fadeOutAndPause(2000);
        if (onAutoSleep) onAutoSleep();
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [sleepEndMs, onAutoSleep]);

  const cycleSleepTimer = () => {
    const mins = !sleepEndMs ? 15 : sleepLeftSec > 45 * 60 ? 0 : sleepLeftSec > 20 * 60 ? 60 : 30;
    if (mins === 0) setSleepEndMs(null);
    else setSleepEndMs(Date.now() + mins * 60 * 1000);
  };

  const handleShare = async () => {
    const label = track?.title ? `Escuchando "${track.title}" en vivo en ${stationName}` : `Escucha ${stationName} en vivo 24/7`;
    try {
      if (navigator.share) {
        await navigator.share({ title: stationName, text: label, url: stationUrl });
        return;
      }
    } catch {}
    try {
      await navigator.clipboard.writeText(`${label} — ${stationUrl}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 2200);
    } catch {}
  };

  const duration = track?.duration || 0;
  const pct = duration > 0 ? Math.min(100, Math.max(0, (elapsed / duration) * 100)) : 0;
  const history = showHistory ? radio.getRecentHistory(5) : [];

  return (
    <div className="w-full max-w-[calc(100vw-2.5rem)] sm:max-w-[340px] mx-auto mt-3 flex flex-col items-center gap-2.5 z-20 relative box-border">
      {duration > 0 && (
        <div className="w-full px-1">
          <div className="w-full h-1 bg-white/10 rounded-full overflow-hidden">
            <div
              className={`h-full bg-gradient-to-r ${barGradient} transition-all duration-1000 ease-linear`}
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="flex justify-between text-[10px] font-mono text-gray-400 mt-1">
            <span>{fmtTime(elapsed)}</span>
            <span>-{fmtTime(Math.max(0, duration - elapsed))}</span>
          </div>
        </div>
      )}

      <div className="flex items-center justify-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => setShowHistory(v => !v)}
          className={`px-2.5 py-1.5 rounded-full text-[10px] font-bold uppercase tracking-wider border backdrop-blur-md flex items-center gap-1.5 transition-all active:scale-95 cursor-pointer ${showHistory ? activeColor : 'bg-black/40 text-gray-300 border-white/10 hover:border-white/25'}`}
          title="Últimos 5 sets"
        >
          <History size={11} />
          <span>Últimos 5</span>
        </button>

        <button
          type="button"
          onClick={handleShare}
          className="px-2.5 py-1.5 rounded-full bg-black/40 hover:bg-black/60 text-[10px] font-bold uppercase tracking-wider text-gray-300 border border-white/10 hover:border-white/25 backdrop-blur-md flex items-center gap-1.5 transition-all active:scale-95 cursor-pointer"
          title="Compartir estación"
        >
          {copied ? <Check size={11} className="text-emerald-400" /> : <Share2 size={11} />}
          <span>{copied ? 'Copiado' : 'Compartir'}</span>
        </button>

        <button
          type="button"
          onClick={cycleSleepTimer}
          className={`px-2.5 py-1.5 rounded-full text-[10px] font-bold uppercase tracking-wider border backdrop-blur-md flex items-center gap-1.5 transition-all active:scale-95 cursor-pointer ${sleepEndMs ? activeColor : 'bg-black/40 text-gray-300 border-white/10 hover:border-white/25'}`}
          title="Temporizador de apagado (15 / 30 / 60 min)"
        >
          <Moon size={11} />
          <span>{sleepEndMs ? fmtTime(sleepLeftSec) : 'Sleep'}</span>
        </button>
      </div>

      {showHistory && (
        <div className="w-full bg-black/85 border border-white/15 rounded-xl p-3 backdrop-blur-xl text-left shadow-2xl overflow-hidden box-border">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[10px] font-bold uppercase tracking-widest text-gray-400">Recién sonaron</span>
            <button type="button" onClick={() => setShowHistory(false)} className="text-gray-400 hover:text-white cursor-pointer">
              <X size={13} />
            </button>
          </div>
          {history.length === 0 ? (
            <p className="text-xs text-gray-500">Cargando historial…</p>
          ) : (
            <ul className="space-y-1.5 w-full">
              {history.map((item, i) => (
                <li key={i} className="flex items-center justify-between gap-2 text-[11px] border-b border-white/5 pb-1 last:border-0 last:pb-0 w-full min-w-0">
                  <span className="text-gray-200 truncate min-w-0 flex-1 text-left">{item.title}</span>
                  <span className="text-gray-500 font-mono text-[10px] shrink-0">{fmtTime(item.duration)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
