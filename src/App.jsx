import { useState, useEffect, useRef } from 'react';
import { radio } from './audio/RadioEngine';
import { Play, Pause, User, RefreshCw, WifiOff, Info, Activity, Speaker, X } from 'lucide-react';
import AdSpace from './components/AdSpace';
import LiveExtras from './components/LiveExtras';
import './App.css';

const CountdownTimer = ({ startedAt, duration }) => {
  const [timeLeft, setTimeLeft] = useState('');

  useEffect(() => {
    if (!startedAt || !duration) return;

    const tick = () => {
      const now = Date.now() / 1000;
      const elapsed = now - startedAt;
      const remaining = duration - elapsed;

      if (remaining <= 0) {
        setTimeLeft('00:00');
        return;
      }

      const h = Math.floor(remaining / 3600);
      const m = Math.floor((remaining % 3600) / 60);
      const s = Math.floor(remaining % 60);

      if (h > 0) {
        setTimeLeft(`${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`);
      } else {
        setTimeLeft(`${m}:${s.toString().padStart(2, '0')}`);
      }
    };

    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [startedAt, duration]);

  if (!timeLeft) return null;

  return <span>{timeLeft}</span>;
};

const DataMonitor = ({ isPlaying, quality }) => {
  const [totalBytes, setTotalBytes] = useState(0);

  useEffect(() => {
    const onStats = (s) => setTotalBytes(s.total);
    radio.onNetworkStats = onStats;
    return () => { radio.onNetworkStats = null; };
  }, []);

  if (!isPlaying) return null;

  const info = { rate: 'HQ AAC', cons: '1.0 MB/min' };

  const totalMB = (Number(totalBytes || 0) / (1024 * 1024)).toFixed(1);

  return (
    <div className="mt-1 flex flex-col items-start opacity-70">
      <div className="flex items-center space-x-1">
        <Activity size={8} className="text-blue-400" />
        <span className="text-[8px] font-mono text-blue-300 tracking-wider">
          {info.rate}
        </span>
      </div>
      <div className="flex items-center space-x-1 mt-[1px]">
        <div className="w-[8px] flex justify-center"><div className="w-1 h-1 rounded-full bg-gray-500"></div></div>
        <span className="text-[8px] font-mono text-gray-400 tracking-wider">
          {info.cons}
        </span>
      </div>
      <div className="flex items-center space-x-1 mt-[1px]">
        <div className="w-[8px] flex justify-center"><div className="w-1 h-1 rounded-full bg-blue-500"></div></div>
        <span className="text-[8px] font-mono text-gray-300 tracking-wider font-bold">
          TOT {totalMB} MB
        </span>
      </div>
    </div>
  );
};

function App() {
  const [isPlaying, setIsPlaying] = useState(false);
  const [track, setTrack] = useState(null);
  const [isBuffering, setIsBuffering] = useState(false);
  const [isLive, setIsLive] = useState(false); // New v2.6.2 State
  const [isOnline, setIsOnline] = useState(true);
  const [quality, setQuality] = useState(radio.currentQuality || '320'); // Track quality state
  const [isReady, setIsReady] = useState(false); // Radio ready state
  const [showInfo, setShowInfo] = useState(false); // Info Modal State

  // Offline 1-hour Mode State
  const [isOfflineMode, setIsOfflineMode] = useState(false);
  const [hasOfflineData, setHasOfflineData] = useState(false);
  const [isDownloading, setIsDownloading] = useState(false);
  const [offlineProgress, setOfflineProgress] = useState(0);

  useEffect(() => {
    if (!('caches' in window)) return;
    caches.open('sergradio-v1').then(async (cache) => {
      const keys = await cache.keys();
      if (keys.length >= 1) setHasOfflineData(true);
    }).catch(() => {});
  }, []);

  const downloadOfflineTracks = async () => {
    if (isDownloading) return;
    setIsDownloading(true);
    setOfflineProgress(0);
    try {
      const res = await fetch(`${import.meta.env.BASE_URL}playlist.json?v=3`);
      if (!res.ok) throw new Error('Failed to fetch playlist');
      const data = await res.json();
      const allTracks = data.tracks || [];
      const queue = [];
      let accSec = 0;
      for (const t of allTracks) {
        const encoded = String(t.file).split('/').map(encodeURIComponent).join('/');
        queue.push({ ...t, download_url: `${import.meta.env.BASE_URL}${encoded}` });
        accSec += Number(t.duration || 600);
        if (accSec >= 3600) break;
      }
      const cache = await caches.open('sergradio-v1');
      let completed = 0;
      const metadata = [];
      for (let i = 0; i < queue.length; i++) {
        const item = queue[i];
        try {
          const trackRes = await fetch(item.download_url, { cache: 'reload' });
          if (!trackRes.ok) throw new Error(`HTTP ${trackRes.status}`);
          const blob = await trackRes.blob();
          if (blob.size < 100000) throw new Error('File too small');
          await cache.put(item.download_url, new Response(blob, {
            status: 200,
            headers: { 'Content-Type': 'audio/mp4' }
          }));
          metadata.push(item);
          completed++;
          setOfflineProgress(Math.round((completed / queue.length) * 100));
        } catch (e) {
          console.error('Offline download failed:', item.title, e);
          if (e.name === 'QuotaExceededError') {
            alert('Almacenamiento lleno. No se pudieron guardar más sets.');
            break;
          }
        }
      }
      localStorage.setItem('sergradio-offline-meta', JSON.stringify(metadata));
      if (completed > 0) {
        setHasOfflineData(true);
        alert('¡Descarga lista! Ya puedes escuchar SERGRadio offline (~1 hr+).');
      }
    } catch (e) {
      alert('Error al descargar offline: ' + e.message);
    } finally {
      setIsDownloading(false);
      setOfflineProgress(0);
    }
  };

  const toggleOfflineMode = async () => {
    if (!isOfflineMode) {
      const metaStr = localStorage.getItem('sergradio-offline-meta');
      if (!metaStr) return;
      const metadata = JSON.parse(metaStr);
      const cache = await caches.open('sergradio-v1');
      const playlist = [];
      for (const item of metadata) {
        const response = await cache.match(item.download_url);
        if (response) {
          const blob = await response.blob();
          if (blob.size > 100000) {
            playlist.push({ ...item, blobUrl: URL.createObjectURL(blob) });
          }
        }
      }
      if (playlist.length > 0) {
        radio.playOffline(playlist);
        setIsOfflineMode(true);
        setIsLive(false);
        setIsPlaying(true);
      }
    } else {
      radio.switchToLive();
      setIsOfflineMode(false);
      setIsLive(true);
    }
  };

  // Server Sleep & 15s Countdown State (v3.2.7)
  const [isServerSleeping, setIsServerSleeping] = useState(false);
  const [sleepCountdown, setSleepCountdown] = useState(15);
  const [sleepBannerDismissed, setSleepBannerDismissed] = useState(false);

  // PWA State removed

  // Visualizer Ref
  const canvasRef = useRef(null);
  const animationRef = useRef(null);
  const particles = useRef([]);

  // Listeners Count State
  const [listeners, setListeners] = useState(0);

  // Detect server sleep during audio buffering / startup
  useEffect(() => {
    let timer;
    if (isBuffering && !isPlaying && !sleepBannerDismissed) {
      timer = setTimeout(() => {
        setIsServerSleeping(true);
      }, 5000);
    } else if (isPlaying || !isBuffering) {
      setIsServerSleeping(false);
    }
    return () => clearTimeout(timer);
  }, [isBuffering, isPlaying, sleepBannerDismissed]);

  // 15 sec countdown timer tick
  useEffect(() => {
    let interval;
    if (isServerSleeping) {
      setSleepCountdown(15);
      interval = setInterval(() => {
        setSleepCountdown((prev) => {
          if (prev <= 1) {
            clearInterval(interval);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);
    } else {
      setSleepCountdown(15);
    }
    return () => clearInterval(interval);
  }, [isServerSleeping]);

  // Serverless 24/7 mode — no Hugging Face polling or server sleeping banners needed
  useEffect(() => {
    setIsServerSleeping(false);
    setListeners(1);
  }, []);

  // Update Media Session Metadata
  useEffect(() => {
    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track ? track.title : "SERGRadio Live",
        artist: track ? track.artist : `${listeners} listeners`,
        artwork: [{ src: 'https://yepzhi.com/SERGRadio/logo.svg', sizes: '512x512', type: 'image/svg+xml' }]
      });
    }
  }, [listeners, track]);


  useEffect(() => {
    // Network Status
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    // PWA Install Prompt - Removed

    // Quality Sync Hook - MUST be set BEFORE init()
    radio.onQualityChange = (q) => {
      setQuality(q);
    };

    const initRadio = async () => {
      // Failsafe: Force entry after 5 seconds no matter what
      const failsafeTimer = setTimeout(() => {
        console.warn("RadioEngine init timed out, forcing start");
        setIsReady(true);
      }, 5000);

      try {
        await radio.init();
      } catch (err) {
        console.error("RadioEngine init failed:", err);
      }

      clearTimeout(failsafeTimer);
      setIsReady(true);
    };
    initRadio();

    // Live serverless mathematical track sync
    radio.onTrackChange = (newTrack) => {
      setTrack(newTrack);
    };

    // Buffering Events
    radio.onLoadStart = () => {
      setIsBuffering(true);
      setIsLive(false);
    };

    radio.onPlay = () => {
      setIsPlaying(true);
      setIsBuffering(false);
      setIsLive(true);
      setIsServerSleeping(false);
    };

    // Watchdog Buffering Hook
    radio.onBufferingChange = (state) => {
      setIsBuffering(state);
    };

    // Quality Sync Hook (moved above initRadio - v3.2.0)

    // Initialize Particles Logic
    const initParticles = (width, height) => {
      const count = 60;
      const newParticles = [];
      for (let i = 0; i < count; i++) {
        newParticles.push({
          x: Math.random() * width,
          y: Math.random() * height,
          baseRadius: Math.random() * 2 + 0.5,
          speedX: (Math.random() - 0.5) * 0.5,
          speedY: (Math.random() - 0.5) * 0.5,
          phase: Math.random() * Math.PI * 2
        });
      }
      particles.current = newParticles;
    };


    // Audio Visualizer Animation Loop
    const renderVisualizer = () => {
      if (!canvasRef.current) return;
      const canvas = canvasRef.current;
      const ctx = canvas.getContext('2d');
      const width = canvas.width;
      const height = canvas.height;

      // Init particles on first run or resize
      if (particles.current.length === 0) {
        initParticles(width, height);
      }

      // Get Data
      const data = radio.getAudioData();

      // Calculate Bass Energy (Low Frequencies)
      let bassEnergy = 0;
      if (data) {
        // Focus on sub-bass/kick range (approx 40-150Hz)
        // Fix for fftSize=64 (Bin width ~690Hz).
        // Bin 0 (0-690Hz) contains all the Kick/Bass energy.
        // Bin 1 (690-1380Hz) is Low Mids.
        for (let i = 0; i < 3; i++) bassEnergy += data[i]; // Check Bins 0-2
        bassEnergy /= 3; // Average
        bassEnergy /= 255; // Normalize 0-1
      }

      // Smooth reaction for idle state
      const reaction = isPlaying && !isBuffering ? bassEnergy : 0.05;

      // "Kick" Detection - Non-linear boost for visual impact (v2.9.7 Sensitivity Boost)
      // Power 1.5 is less punishing to low values than 2.0. Multiplier 6 ensures visibility.
      const kick = Math.pow(reaction, 1.5) * 6;

      ctx.clearRect(0, 0, width, height);

      // Draw Particles
      particles.current.forEach(p => {
        // Dynamic Movement: Speed up on bass hits
        const speedMultiplier = 1 + (kick * 2);

        p.x += p.speedX * speedMultiplier;
        p.y += p.speedY * speedMultiplier;

        // Wrap around
        if (p.x < 0) p.x = width;
        if (p.x > width) p.x = 0;
        if (p.y < 0) p.y = height;
        if (p.y > height) p.y = 0;

        // Visual Reaction
        // Radius pulses significantly with bass
        const radius = p.baseRadius + (kick * 3);

        // Opacity increases with energy
        const alpha = 0.2 + (reaction * 0.8);

        ctx.beginPath();
        ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = `rgba(255, 255, 255, ${alpha})`; // White core
        ctx.shadowBlur = kick * 15; // Glow pulses with kick
        ctx.shadowColor = '#3b82f6'; // Blue glow
        ctx.fill();

        // Draw connections for "Antigravity" web effect
        // Only connect nearby particles if loud enough
        if (reaction > 0.2) {
          particles.current.forEach(p2 => {
            const dx = p.x - p2.x;
            const dy = p.y - p2.y;
            const dist = Math.sqrt(dx * dx + dy * dy);
            if (dist < 50) {
              ctx.beginPath();
              ctx.moveTo(p.x, p.y);
              ctx.lineTo(p2.x, p2.y);
              ctx.strokeStyle = `rgba(59, 130, 246, ${0.1 + reaction * 0.2})`; // faint blue lines
              ctx.lineWidth = 0.5;
              ctx.stroke();
            }
          });
        }
      });

      animationRef.current = requestAnimationFrame(renderVisualizer);
    };

    renderVisualizer();

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
      if (animationRef.current) cancelAnimationFrame(animationRef.current);
    };
  }, [isPlaying]);

  const togglePlay = () => {
    // Resume Audio Context (Browser Policy)
    radio.resumeContext();

    if (isPlaying) {
      radio.pause();
      setIsServerSleeping(false);
    } else {
      setSleepBannerDismissed(false);
      radio.play();
    }
    setIsPlaying(!isPlaying);
  };


  const toggleQuality = () => {
    const newQ = quality === '320' ? '192' : '320';
    setQuality(newQ);
    radio.setQuality(newQ);
  };

  return (
    <div className="container min-h-[100dvh] flex flex-col items-center justify-center p-4 md:p-5 pb-16 md:pb-20 relative z-10 w-full max-w-4xl mx-auto">

      {/* Loading Screen - Waking Radio */}
      {!isReady && (
        <div className="fixed inset-0 bg-[#080c10] flex flex-col items-center justify-center z-50 p-6 text-center font-mono">
          
          {/* Animated SVG Radar / Server Connection */}
          <div className="relative w-32 h-32 mb-8">
            <div className="absolute inset-0 rounded-full border-[3px] border-[#00ff88]/20 animate-ping" style={{ animationDuration: '2.5s' }}></div>
            <div className="absolute inset-2 rounded-full border-2 border-[#00ff88]/40 border-t-transparent animate-spin" style={{ animationDuration: '3s' }}></div>
            <div className="absolute inset-6 rounded-full border-2 border-[#00ff88]/80 border-b-transparent animate-spin" style={{ animationDirection: 'reverse', animationDuration: '1.5s' }}></div>
            <div className="absolute inset-0 flex items-center justify-center text-[#00ff88]">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="w-10 h-10 animate-pulse">
                <path strokeLinecap="round" strokeLinejoin="round" d="M8.288 15.038a5.25 5.25 0 017.424 0M5.106 11.856c3.807-3.808 9.98-3.808 13.788 0M1.924 8.674c5.565-5.565 14.587-5.565 20.152 0M12.53 18.22l-.53.53-.53-.53a.75.75 0 011.06 0z" />
              </svg>
            </div>
          </div>
          
          <h1 className="logo-text text-4xl md:text-5xl font-black tracking-tighter mb-8 text-white drop-shadow-lg">
            <span className="text-[#00ff88] serg-blue-text" style={{ color: '#00ff88', textShadow: '0 0 15px rgba(0,255,136,0.4)' }}>SERG</span>
            <span className="text-gray-100">Radio</span>
          </h1>

          <div className="flex flex-col items-center gap-3 mb-10 w-full max-w-sm">
            <div className="flex items-center gap-3 w-full">
              <span className="w-2 h-2 rounded-full bg-[#00ff88] animate-pulse"></span>
              <div className="h-px flex-1 bg-gradient-to-r from-[#00ff88]/50 to-transparent"></div>
              <span className="text-[#00ff88] font-bold text-sm md:text-base uppercase tracking-widest whitespace-nowrap">
                Contacting Server
              </span>
              <div className="h-px flex-1 bg-gradient-to-l from-[#00ff88]/50 to-transparent"></div>
              <span className="w-2 h-2 rounded-full bg-[#00ff88] animate-pulse"></span>
            </div>
            
            <div className="text-gray-400 text-xs md:text-sm font-medium tracking-wide mt-2">
              <span>Powering up audio engines. Please wait </span>
              <span className="text-white font-bold">{sleepCountdown}s</span>
              <span>...</span>
            </div>
            <div className="text-cyan-400 text-xs font-semibold tracking-wide mt-1">
              <span>Please refresh site</span>
            </div>
          </div>

          {/* Failsafe Button - shows after 3s */}
          <button
            onClick={() => setIsReady(true)}
            className="mt-4 px-4 py-2 rounded-md border border-gray-800 text-gray-500 hover:bg-gray-800/50 hover:text-[#00ff88] hover:border-[#00ff88]/30 transition-all duration-300 text-xs uppercase tracking-[0.2em] font-bold animate-in fade-in duration-1000 delay-3000 opacity-0 fill-mode-forwards"
            style={{ animationDelay: '3s', animationFillMode: 'forwards' }}
          >
            [ Force Start ]
          </button>
        </div>
      )}

      {/* Network Warning */}
      {!isOnline && (
        <div className="fixed top-0 left-0 w-full bg-blue-900/90 text-white z-50 text-center py-2 text-sm font-bold flex items-center justify-center gap-2 backdrop-blur-md">
          <WifiOff size={16} />
          <span>Connection Lost</span>
        </div>
      )}

      {/* Logo Section */}
      <div className="text-center mb-6 relative">
        <h1 className="logo-base text-6xl md:text-8xl font-black tracking-tighter mb-0">
          <span className="text-blue-700 tracking-tighter serg-blue-text">SERG</span><span className="radio-gradient-text">Radio</span>
        </h1>
        <div className="text-right pr-2 md:pr-4 -mt-1">
          <span className="text-gray-500 font-bold text-xs md:text-sm tracking-wide lowercase">by </span>
          <a href="https://www.instagram.com/sergrdz?utm_source=ig_web_button_share_sheet&igsh=ZDNlZDc0MzIxNw==" target="_blank" rel="noreferrer" className="text-blue-500 font-black text-xs md:text-sm hover:text-white transition-all uppercase">@SERG</a>
        </div>
      </div>

      {/* Live Status & Listeners - REMOVED (Moved below) */}

      {/* Player Card (Glass - Extra Foggy) */}
      <div className="glass-panel backdrop-blur-3xl rounded-[30px] p-6 md:p-8 lg:p-10 w-full md:w-auto min-w-[300px] md:min-w-[450px] flex flex-col items-center gap-4 md:gap-5 mb-1 transition-all duration-500 relative overflow-hidden">

        {/* Real-Time Visualizer (Canvas Background) */}
        <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 pointer-events-none opacity-60 z-0 h-32">
          <canvas ref={canvasRef} width={450} height={150} className="w-full h-full object-contain"></canvas>
        </div>


        {/* Top LEFT Status (v2.6.2) */}
        {(isPlaying || isBuffering) && <div className="absolute top-6 left-6 z-20 flex flex-col items-start animate-in fade-in duration-500">
          <div className={`flex items-center space-x-2 px-3 py-1.5 rounded-full bg-black/60 border border-white/10 shadow-lg backdrop-blur-md transition-all duration-300 ${isBuffering ? 'animate-pulse border-emerald-500/50' : ''}`}>
            <div className={`w-1.5 h-1.5 rounded-full ${isBuffering ? 'bg-yellow-500' : (!isOnline ? 'bg-red-500' : 'bg-emerald-400')}`}></div>
            <span className={`text-[9px] uppercase tracking-widest font-bold ${isBuffering ? 'text-yellow-500' : (!isOnline ? 'text-red-500' : 'text-emerald-400')}`}>
              {isServerSleeping ? 'Waking Server...' : (isBuffering ? 'Reconnecting...' : (!isOnline ? 'Unstable' : 'Stable'))}
            </span>
          </div>
          {/* Data Rate Indicator */}
          <DataMonitor isPlaying={isPlaying} quality={quality} />
        </div>
        }

        {/* Bottom LEFT Refresh Button (v2.6.2) */}
        {(isPlaying || isBuffering) && (
          <div className="absolute bottom-6 left-6 z-20 flex items-center gap-2">
            <button
              onClick={() => radio.reconnect()}
              className="p-2 rounded-full bg-black/40 hover:bg-black/80 text-gray-500 hover:text-white transition-all active:scale-90 border border-white/5 hover:border-white/20 shadow-lg backdrop-blur-md"
              title="Force Refresh Connection">
              <RefreshCw size={14} />
            </button>
            {/* Speaker Selection Button (v3.2.5) - Hidden on iOS (not supported) */}
            {!/iPhone|iPad|iPod/i.test(navigator.userAgent) && (
              <button
                onClick={() => radio.selectAudioOutput()}
                className="p-2 rounded-full bg-black/40 hover:bg-black/80 text-gray-500 hover:text-white transition-all active:scale-90 border border-white/5 hover:border-white/20 shadow-lg backdrop-blur-md"
                title="Select Audio Output">
                <Speaker size={14} />
              </button>
            )}
          </div>
        )}

        {/* Quality Toggle & Info (Mirroring Refresh) */}


        {/* Top Right Status & Logo */}
        <div className="absolute top-6 right-6 z-20 flex flex-col items-end gap-1">
          <div className={`text-xs uppercase tracking-[2px] font-bold flex items-center gap-2 leading-none ${isLive ? 'text-blue-500' : 'text-gray-500'}`}>
            {isPlaying && isLive && <span className="w-2 h-2 rounded-full bg-blue-600 live-dot-anim relative top-[0.5px]"></span>}
            <span>{isPlaying ? (isServerSleeping ? 'WAKING UP...' : (isBuffering ? 'BUFFERING...' : 'LIVE')) : ''}</span>
          </div>
          {/* HD Radio Logo - Top Right */}
          <img src="/SERGRadio/hd-logo.png" alt="HD Radio" className="h-5 opacity-90 mt-1" />

          {/* Timer - Force Right Side (v2.8.7) */}
          {track && track.duration > 0 && (
            <div className="flex flex-col items-end mt-2 opacity-90">
              <span className="text-[9px] text-gray-400 font-bold tracking-wider uppercase">Ends in</span>
              <span className="text-[11px] text-blue-400 font-mono font-bold tracking-wider">
                <CountdownTimer startedAt={track.started_at} duration={track.duration} />
              </span>
            </div>
          )}
        </div>

        {/* Server Sleep 15s Countdown Overlay/Banner (v3.2.7) */}
        {isServerSleeping && !isPlaying && !sleepBannerDismissed && (
          <div className="w-full max-w-xs md:max-w-sm bg-gradient-to-b from-blue-950/95 via-gray-900/95 to-black/95 border border-blue-500/40 rounded-2xl p-4 my-2 backdrop-blur-xl shadow-2xl flex flex-col items-center justify-center text-center animate-in fade-in zoom-in duration-300 relative z-30">
            {/* Close Button X */}
            <button
              type="button"
              onClick={() => {
                setIsServerSleeping(false);
                setSleepBannerDismissed(true);
              }}
              className="absolute top-3 right-3 p-1.5 rounded-full text-gray-400 hover:text-white hover:bg-white/10 transition-colors cursor-pointer z-10"
              title="Cerrar anuncio"
              aria-label="Cerrar anuncio"
            >
              <X size={16} />
            </button>

            <div className="flex items-center gap-2 mb-1">
              <span className="w-2 h-2 rounded-full bg-cyan-400 animate-ping"></span>
              <span className="text-[10px] uppercase font-bold tracking-widest text-cyan-400 bg-blue-500/10 px-2.5 py-0.5 rounded-full border border-blue-500/20">
                15 sec. countdown
              </span>
            </div>
            
            <h3 className="text-sm md:text-base font-black tracking-tight text-white mb-0.5">
              Waking up server
            </h3>
            
            <div className="text-lg md:text-xl font-black text-white font-mono tracking-tight my-1">
              <span className="text-blue-400 text-2xl font-bold">{sleepCountdown}</span>
              <span> to live Jamz!</span>
            </div>

            <p className="text-xs text-cyan-300 font-semibold tracking-wide mt-1">
              Please refresh site
            </p>

            <div className="w-full bg-gray-800/80 h-1.5 rounded-full overflow-hidden mt-2">
              <div 
                className="bg-gradient-to-r from-blue-600 via-cyan-400 to-blue-500 h-full transition-all duration-1000 ease-linear"
                style={{ width: `${(sleepCountdown / 15) * 100}%` }}
              ></div>
            </div>
          </div>
        )}

        {/* Play Button */}
        <button
          onClick={togglePlay}
          className={`play-btn-glow w-28 h-28 md:w-32 md:h-32 rounded-full flex items-center justify-center text-blue-500 hover:text-white transition-colors cursor-pointer relative group mt-4 z-10 ${isBuffering ? 'animate-pulse' : ''}`}
        >
          {/* Spinner Ring if buffering */}
          {isBuffering && isPlaying ? (
            <div className="absolute inset-0 border-4 border-blue-500/30 border-t-blue-500 rounded-full animate-spin"></div>
          ) : null}
          <div className="relative z-10">
            {isPlaying ? (
              isBuffering ? null : <Pause size={48} fill="currentColor" />
            ) : (
              <Play size={48} fill="currentColor" className="ml-2" />
            )}
          </div>
        </button>

        {/* Quality Controls (Moved above Song Name - v3.2.0) */}
        {(isPlaying || isBuffering) && (
          <div className="w-full max-w-[350px] flex justify-end px-4 -mt-3 mb-0 z-30 pointer-events-auto relative">
            <div className="flex items-center gap-2">
              {/* Single HQ Stream Badge */}
              <span
                className="px-3 py-1 rounded-full bg-black/40 text-[9px] font-bold text-blue-400 border border-white/10 shadow-lg backdrop-blur-md uppercase tracking-wider flex items-center gap-1.5"
                title="HQ Audio Stream"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-blue-400"></span>
                <span>HQ</span>
              </span>

              {/* Info Button (Press-to-Hold) */}
              <button
                onMouseDown={(e) => { e.stopPropagation(); setShowInfo(true); }}
                onMouseUp={(e) => { e.stopPropagation(); setShowInfo(false); }}
                onMouseLeave={(e) => { e.stopPropagation(); setShowInfo(false); }}
                onTouchStart={(e) => { e.stopPropagation(); setShowInfo(true); }}
                onTouchEnd={(e) => { e.stopPropagation(); setShowInfo(false); }}
                className="p-1.5 rounded-full bg-black/40 hover:bg-black/60 text-gray-400 hover:text-white border border-white/5 hover:border-white/20 backdrop-blur-md transition-all active:scale-95 select-none"
              >
                <Info size={12} />
              </button>
            </div>
          </div>
        )}

        {/* Now Playing Info */}
        <div className="text-center min-h-[60px] flex flex-col items-center justify-center z-10">
          {!isPlaying && (
            <div className="text-xs uppercase tracking-[2px] mb-1.5 font-medium text-gray-500">
              CLICK TO START
            </div>
          )}

          <div className={`transition - all duration - 500 ${isPlaying ? 'opacity-100 transform translate-y-0' : 'opacity-0 transform translate-y-2'} `}>
            {/* Track Title */}
            {track && track.title && (
              <div className="relative inline-block flex flex-col items-center">


                <h2 className="text-sm md:text-base font-bold text-white mb-0.5 drop-shadow-md max-w-[250px] md:max-w-[340px] text-center leading-snug">
                  {track.title}
                </h2>
              </div>
            )}
            <p className="text-gray-400 font-light text-xs md:text-sm mb-1 pt-0.5">
              Streaming Live 24/7
            </p>
            <p className="text-gray-600 text-[10px] tracking-wider font-medium">
              Non-Stop Music, No Ads.
            </p>

            <LiveExtras
              track={track}
              isPlaying={isPlaying}
              accent="blue"
              stationName="SERGRadio"
              stationUrl="https://yepzhi.com/SERGRadio/"
              onAutoSleep={() => setIsPlaying(false)}
            />
          </div>

        </div>
      </div>

      {/* Listeners Info (Bottom Right of Player) */}
      <div className="w-full md:w-auto min-w-[300px] md:min-w-[450px] flex justify-end px-4 mb-2 md:mb-3">
        <div className="text-gray-500 text-[10px] uppercase tracking-wider font-bold flex items-center space-x-1">
          <User size={10} />
          <span>{listeners} Listening</span>
        </div>
      </div>


      {/* AdSpace */}
      <div className="w-full flex justify-center mb-2 md:mb-4">
        <AdSpace />
      </div>

      {/* Cross Link: hopRadio */}
      <div className="w-full flex justify-center mb-4 pointer-events-auto z-30">
        <a href="https://yepzhi.com/hopRadio/" className="group relative px-6 py-2.5 bg-black/40 backdrop-blur-xl border border-red-900/50 rounded-full flex items-center gap-3 hover:bg-black/80 transition-all hover:scale-105 hover:shadow-[0_0_60px_rgba(220,38,38,0.6)]">
          <span className="text-xs text-gray-400 uppercase tracking-widest font-semibold group-hover:text-gray-300">Listen</span>
          <span className="text-xl font-black tracking-tight"><span className="text-[#fbbf24] drop-shadow-[0_0_8px_rgba(251,191,36,0.6)]">hop</span><span className="text-red-500 drop-shadow-[0_0_8px_rgba(255,0,0,0.8)]">Radio</span></span>
          <svg className="w-5 h-5 text-gray-400 group-hover:text-white transition-transform group-hover:translate-x-1" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M17 8l4 4m0 0l-4 4m4-4H3"></path></svg>
        </a>
      </div>



      {/* Info Floating Toast (Centered & Simplified) */}
      {showInfo && (
        <div className="fixed top-1/2 left-1/2 transform -translate-x-1/2 -translate-y-1/2 z-50 pointer-events-none animate-in fade-in zoom-in-95 duration-200">
          <div className="bg-black/40 backdrop-blur-xl border border-white/10 rounded-2xl p-4 shadow-2xl min-w-[200px]">
            <div className="flex flex-col gap-2">
              <div className="flex justify-between items-center text-[10px] border-b border-white/5 pb-2">
                <span className="font-bold text-gray-200 tracking-wider">DATA USAGE</span>
                <Info size={12} className="text-blue-400" />
              </div>
              <div className="flex justify-between items-center">
                <div className="flex flex-col">
                  <span className="text-[10px] text-blue-400 font-bold">HQ AAC</span>
                  <span className="text-[8px] text-gray-500 tracking-tight">128kbps AAC · 24/7 Live</span>
                </div>
                <span className="text-[10px] text-gray-300 font-mono">~60 MB/h</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Footer (Centered + Merged Legal) */}
      <div className="w-full max-w-[450px] flex flex-col items-center gap-4 mt-8 pb-6 z-20 pointer-events-auto">

        {/* Offline 1-hour Controls */}
        <div className="flex items-center gap-2">
          {isDownloading ? (
            <div className="flex items-center gap-2 px-4 py-2 rounded-full bg-gray-900/80 border border-gray-700 text-xs font-mono text-blue-400">
              <span>Downloading {offlineProgress}%</span>
            </div>
          ) : (
            <>
              <button
                onClick={downloadOfflineTracks}
                className="px-4 py-2 rounded-full bg-black/40 border border-gray-700 hover:bg-gray-800 text-gray-400 hover:text-white transition-all text-[10px] tracking-wide font-bold backdrop-blur-md cursor-pointer"
              >
                {hasOfflineData ? 'Update Offline' : 'Download 1-hour offline'}
              </button>
              {hasOfflineData && (
                <button
                  onClick={toggleOfflineMode}
                  className={`px-4 py-2 rounded-full border transition-all text-[10px] uppercase tracking-wider font-bold backdrop-blur-md cursor-pointer ${isOfflineMode ? 'bg-blue-600 border-blue-500 text-white' : 'bg-black/40 border-gray-700 text-gray-400 hover:text-white'}`}
                >
                  {isOfflineMode ? 'Go Live' : 'Go Offline'}
                </button>
              )}
            </>
          )}
        </div>



        {/* Legal Text & Credits (Merged) */}
        <div className="text-center mt-2 px-4 opacity-60 hover:opacity-100 transition-opacity duration-300">
          <div className="flex items-center justify-center gap-2 mb-2">
            <span className="text-gray-500 text-[10px] tracking-wide font-medium mr-1">Mixes by</span>
            <a href="https://www.instagram.com/sergrdz?utm_source=ig_web_button_share_sheet&igsh=ZDNlZDc0MzIxNw==" target="_blank" rel="noreferrer" className="px-3 py-1 rounded-full bg-gradient-to-br from-gray-900 to-black border border-gray-800 text-blue-500 hover:text-blue-400 hover:border-blue-900 transition-all font-bold shadow-sm text-[10px]">
              @SERG
            </a>
            <span className="text-gray-700 mx-1">•</span>
            <span className="text-gray-500 text-[10px] tracking-wide font-medium mr-1">Site by</span>
            <a href="https://yepzhi.com" target="_blank" rel="noreferrer" className="px-3 py-1 rounded-full bg-gradient-to-br from-gray-900 to-black border border-gray-800 text-blue-500 hover:text-blue-400 hover:border-blue-900 transition-all font-bold shadow-sm text-[10px]">
              @yepzhi
            </a>
          </div>

          <div className="flex flex-col items-center gap-1">
            <p className="text-[9px] text-gray-600 leading-relaxed max-w-sm mx-auto">
              v3.2.5, Made by @yepzhi, design and music selection by @yepzhi for hopRadio, SERGRadio mixes by @SERG.
              <br />
              hopRadio/SERGRadio are property of @yepzhi. All Rights Reserved 2025.
              <br />
              We don't play what you want, we play what you need.
            </p>
          </div>
        </div>

      </div>


    </div>
  );
}

export default App;
