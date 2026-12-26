// Serverless Mathematical UTC Sync RadioEngine for SERGRadio (Zero Hugging Face, 24/7 Always-On)
// Hardened for iOS Safari / Android lock-screen background playback & zero audio overlap:
//  - Strictly ONE single <audio> element on mobile (iOS blocks 2nd <audio>.play() in background & ignores .volume)
//  - Prefetches next segment into browser HTTP cache on mobile without creating a 2nd <audio> element
//  - Synchronously calls .play() on the same <audio> element inside `ended` so iOS AVAudioSession never drops
//  - Guards against duration-rounding loops on `ended` and cancels any crossfade/prefetch audio on pause/reload

const IS_MOBILE =
    typeof navigator !== 'undefined' &&
    (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));

export const radio = new class RadioEngine {
    constructor() {
        this.basePath = (import.meta?.env?.BASE_URL || '/SERGRadio/').replace(/\/?$/, '/');
        this.playlist = [];
        this.totalDuration = 0;

        this.audio = null;
        this.prefetchAudio = null;
        this.prefetchedFile = null;
        this.isPlaying = false;
        this.shouldBePlaying = false;
        this.volume = 1.0;
        this.currentQuality = '320';
        this.currentTrackIndex = -1;
        this.currentTrack = null;
        this.nextTrack = null;

        // Offline mode support
        this.isOffline = false;
        this.offlinePlaylist = [];
        this.offlineIndex = 0;

        // UI Hooks
        this.onPlay = null;
        this.onLoadStart = null;
        this.onTrackChange = null;
        this.onQualityChange = null;
        this.onBufferingChange = null;
        this.onNetworkStats = null;
        this.onAudioOutputChange = null;

        // Web Audio Analyser (Desktop only — never hijacks iOS/Android background audio)
        this.context = null;
        this.analyser = null;
        this.sourceNode = null;
        this.dataArray = null;
        this.currentOutputDevice = null;

        this._initialized = false;
        this._metaInterval = null;
        this._statsInterval = null;
        this._stallTimer = null;
        this._crossfading = false;
        this._crossfadeTimer = null;
        this._loadToken = 0;
        this._lastEndedAt = 0;
        this.clockOffsetMs = 0;
        this.sessionTotalBytes = 0;
    }

    async init() {
        if (this._initialized) return;
        this._initialized = true;

        try {
            const t0 = Date.now();
            const res = await fetch(`${this.basePath}playlist.json?v=4`, { cache: 'no-store' });
            const t1 = Date.now();
            const dateHdr = res.headers.get('date');
            if (dateHdr) {
                const serverMs = Date.parse(dateHdr);
                if (Number.isFinite(serverMs)) {
                    const rttHalf = Math.round((t1 - t0) / 2);
                    this.clockOffsetMs = (serverMs + rttHalf) - t1;
                }
            }
            if (res.ok) {
                const data = await res.json();
                this.playlist = Array.isArray(data.tracks) ? data.tracks : [];
                this.totalDuration = Number(data.totalDuration || 0);
            }
        } catch (err) {
            console.error('RadioEngine: failed to load playlist.json', err);
        }

        this._ensureAudioElement();
        this._bindGlobalRecovery();
        this._syncMetadataOnly();

        this._metaInterval = setInterval(() => {
            if (!this.isOffline) {
                this._syncMetadataOnly();
                this._checkDrift();
            }
        }, 3000);

        if (this.onQualityChange) this.onQualityChange(this.currentQuality);
    }

    _bindGlobalRecovery() {
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible' && this.shouldBePlaying && this.audio) {
                    if (this.audio.paused || this.audio.ended) {
                        if (this.isOffline) this.audio.play().catch(() => {});
                        else this._loadLivePosition(true);
                    }
                }
            });
        }
        if (typeof window !== 'undefined') {
            window.addEventListener('online', () => {
                if (this.shouldBePlaying && !this.isOffline && this.audio && this.audio.paused) {
                    this._loadLivePosition(true);
                }
            });
        }
        if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            try {
                navigator.mediaSession.setActionHandler('play', () => this.play());
                navigator.mediaSession.setActionHandler('pause', () => this.pause());
                navigator.mediaSession.setActionHandler('stop', () => this.pause());
            } catch {}
        }
    }

    _cancelCrossfade() {
        clearInterval(this._crossfadeTimer);
        this._crossfadeTimer = null;
        this._crossfading = false;
        if (this.prefetchAudio && this.prefetchAudio !== this.audio) {
            try {
                this.prefetchAudio.pause();
                this.prefetchAudio.currentTime = 0;
            } catch {}
        }
    }

    _ensureAudioElement() {
        if (this.audio) return;
        const audio = new Audio();
        audio.crossOrigin = 'anonymous';
        audio.preload = 'auto';
        audio.setAttribute('playsinline', '');
        audio.setAttribute('webkit-playsinline', '');
        audio.volume = this.volume;

        audio.addEventListener('waiting', () => {
            if (audio !== this.audio) return;
            if (this.shouldBePlaying && this.onBufferingChange) this.onBufferingChange(true);
        });
        audio.addEventListener('stalled', () => {
            if (audio !== this.audio || !this.shouldBePlaying) return;
            clearTimeout(this._stallTimer);
            this._stallTimer = setTimeout(() => {
                if (audio === this.audio && this.shouldBePlaying && (this.audio.readyState < 3 || this.audio.paused)) {
                    if (this.isOffline) this.audio.play().catch(() => {});
                    else this._loadLivePosition(true);
                }
            }, 4500);
        });
        audio.addEventListener('playing', () => {
            if (audio !== this.audio) return;
            clearTimeout(this._stallTimer);
            this.isPlaying = true;
            if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
                try { navigator.mediaSession.playbackState = 'playing'; } catch {}
            }
            if (this.onBufferingChange) this.onBufferingChange(false);
            if (this.onPlay) this.onPlay();
        });
        audio.addEventListener('timeupdate', () => {
            if (audio !== this.audio || !this.shouldBePlaying || this.isOffline || !this.nextTrack) return;
            if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
            const remaining = audio.duration - audio.currentTime;
            if (remaining <= 15) {
                this._prefetchNext(this.nextTrack.file);
            }
            // Crossfade ONLY on desktop — on iOS/Android, a 2nd <audio> element cannot play in lock-screen
            // background and iOS ignores audio.volume, causing overlapping streams or silence.
            if (!IS_MOBILE && remaining <= 2.6 && remaining > 0.2 && !this._crossfading) {
                this._triggerCrossfade();
            }
        });
        audio.addEventListener('pause', () => {
            if (audio !== this.audio) return;
            if (!this.shouldBePlaying) {
                this.isPlaying = false;
                if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
                    try { navigator.mediaSession.playbackState = 'paused'; } catch {}
                }
                return;
            }
            if (!this._crossfading && !audio.ended && !audio.error && typeof document !== 'undefined' && document.visibilityState === 'visible') {
                setTimeout(() => {
                    if (audio === this.audio && this.shouldBePlaying && !this._crossfading && audio.paused && !audio.ended) {
                        audio.play().catch(() => {});
                    }
                }, 450);
            }
        });
        audio.addEventListener('ended', () => {
            if (audio !== this.audio || !this.shouldBePlaying) return;
            const now = Date.now();
            if (now - this._lastEndedAt < 800) return;
            this._lastEndedAt = now;
            if (this.isOffline) this.playNextOffline();
            else this._advanceAfterTrackEnd();
        });
        audio.addEventListener('error', () => {
            if (audio !== this.audio || !this.shouldBePlaying) return;
            setTimeout(() => {
                if (audio === this.audio && this.shouldBePlaying) {
                    if (this.isOffline) this.playNextOffline();
                    else this._loadLivePosition(true);
                }
            }, 1500);
        });

        this.audio = audio;
    }

    _prefetchNext(file) {
        if (!file || this.prefetchedFile === file) return;
        this.prefetchedFile = file;
        const url = this._trackUrl(file);
        if (IS_MOBILE) {
            fetch(url, { mode: 'cors', credentials: 'omit' }).catch(() => {});
            return;
        }
        if (!this.prefetchAudio) {
            this.prefetchAudio = new Audio();
            this.prefetchAudio.crossOrigin = 'anonymous';
            this.prefetchAudio.preload = 'auto';
            this.prefetchAudio.setAttribute('playsinline', '');
        }
        this.prefetchAudio.src = url;
        this.prefetchAudio.load();
    }

    _triggerCrossfade() {
        if (IS_MOBILE || this._crossfading || !this.nextTrack || !this.audio) return;
        const incoming = this.prefetchAudio;
        if (!incoming || !incoming.src || incoming.readyState < 2) return;

        this._crossfading = true;
        const outgoing = this.audio;
        const targetVol = this.volume;
        const nextTrackObj = this.nextTrack;
        const nextIdx = (this.currentTrackIndex + 1) % this.playlist.length;

        try {
            incoming.currentTime = 0;
            incoming.volume = 0.01;
            const playPromise = incoming.play();
            if (playPromise && typeof playPromise.catch === 'function') {
                playPromise.catch(() => { this._cancelCrossfade(); });
            }
        } catch {
            this._cancelCrossfade();
            return;
        }

        const steps = 20;
        const stepMs = 120;
        let step = 0;
        clearInterval(this._crossfadeTimer);
        this._crossfadeTimer = setInterval(() => {
            if (!this.shouldBePlaying) {
                this._cancelCrossfade();
                return;
            }
            step++;
            const ratio = Math.min(1, step / steps);
            try {
                incoming.volume = Math.min(1, Math.max(0, targetVol * ratio));
                outgoing.volume = Math.min(1, Math.max(0, targetVol * (1 - ratio)));
            } catch {}
            if (step >= steps) {
                clearInterval(this._crossfadeTimer);
                this._crossfadeTimer = null;
                try { outgoing.pause(); outgoing.volume = targetVol; } catch {}

                const posSec = incoming.currentTime || 0;
                const token = ++this._loadToken;
                outgoing.onloadedmetadata = () => {
                    outgoing.onloadedmetadata = null;
                    if (token !== this._loadToken || !this.shouldBePlaying) {
                        try { incoming.pause(); } catch {}
                        return;
                    }
                    try { outgoing.currentTime = posSec; } catch {}
                    outgoing.play().catch(() => {});
                    try { incoming.pause(); incoming.currentTime = 0; } catch {}
                };
                outgoing.src = incoming.src;
                outgoing.load();

                this.prefetchedFile = null;
                this.currentTrackIndex = nextIdx;
                this.currentTrack = nextTrackObj;
                this.nextTrack = this.playlist[(nextIdx + 1) % this.playlist.length];
                const startedAt = Math.floor(Date.now() / 1000 - posSec);
                if (this.onTrackChange) {
                    this.onTrackChange({
                        title: nextTrackObj.title,
                        artist: nextTrackObj.artist,
                        duration: nextTrackObj.duration,
                        started_at: startedAt
                    });
                }
                this._crossfading = false;
            }
        }, stepMs);
    }

    _advanceAfterTrackEnd() {
        if (!this.playlist.length || !this.audio) return;
        const pos = this.getLivePosition();
        let nextIdx = pos ? pos.index : 0;
        let liveOffset = pos ? pos.offset : 0;

        if (
            this.currentTrackIndex >= 0 &&
            nextIdx === this.currentTrackIndex &&
            liveOffset > Math.max(5, (Number(this.currentTrack?.duration) || 30) - 10)
        ) {
            nextIdx = (this.currentTrackIndex + 1) % this.playlist.length;
            liveOffset = 0;
        }
        this._playTrackAt(nextIdx, liveOffset, true);
    }

    getRecentHistory(count = 5) {
        if (!this.playlist.length) return [];
        const pos = this.getLivePosition();
        const cur = pos ? pos.index : 0;
        const out = [];
        const n = Math.min(count, Math.max(0, this.playlist.length - 1));
        for (let i = 1; i <= n; i++) {
            const idx = (cur - i + this.playlist.length) % this.playlist.length;
            const t = this.playlist[idx];
            out.push({ title: t.title, artist: t.artist, duration: t.duration });
        }
        return out;
    }

    fadeOutAndPause(durationMs = 2000) {
        if (!this.audio || !this.isPlaying || IS_MOBILE) { this.pause(); return; }
        const startVol = this.volume;
        const steps = 16;
        let step = 0;
        const timer = setInterval(() => {
            step++;
            try { this.audio.volume = Math.max(0, startVol * (1 - step / steps)); } catch {}
            if (step >= steps) {
                clearInterval(timer);
                this.pause();
                try { this.audio.volume = startVol; } catch {}
            }
        }, Math.max(50, Math.floor(durationMs / steps)));
    }

    _initAudioGraph() {
        if (IS_MOBILE || this.context || !this.audio) return;
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (!AudioCtx) return;
            this.context = new AudioCtx();
            this.analyser = this.context.createAnalyser();
            this.analyser.fftSize = 256;
            this.analyser.smoothingTimeConstant = 0.82;
            this.dataArray = new Uint8Array(this.analyser.frequencyBinCount);
            this.sourceNode = this.context.createMediaElementSource(this.audio);
            this.sourceNode.connect(this.analyser);
            this.analyser.connect(this.context.destination);
        } catch (err) {
            console.warn('RadioEngine: WebAudio visualizer init skipped:', err.message);
        }
    }

    resumeContext() {
        if (IS_MOBILE) return;
        if (!this.context) this._initAudioGraph();
        if (this.context && this.context.state === 'suspended') {
            this.context.resume().catch(() => {});
        }
    }

    nowMs() {
        return Date.now() + (this.clockOffsetMs || 0);
    }

    _checkDrift() {
        if (!this.shouldBePlaying || !this.isPlaying || this.isOffline || this._crossfading || !this.audio) return;
        if (IS_MOBILE && typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
        const pos = this.getLivePosition();
        if (!pos || !this.currentTrack || pos.track.file !== this.currentTrack.file) return;
        const drift = Math.abs((this.audio.currentTime || 0) - pos.offset);
        if (drift > 2.5 && Number.isFinite(this.audio.duration) && pos.offset < this.audio.duration - 2) {
            try { this.audio.currentTime = pos.offset + 0.15; } catch {}
        }
    }

    getLivePosition(nowMs = this.nowMs()) {
        if (!this.playlist.length || !this.totalDuration) return null;
        const cycleSec = (nowMs / 1000) % this.totalDuration;
        let acc = 0;
        for (let i = 0; i < this.playlist.length; i++) {
            const dur = Number(this.playlist[i].duration || 600);
            if (cycleSec < acc + dur) {
                const nextIdx = (i + 1) % this.playlist.length;
                return {
                    index: i,
                    track: this.playlist[i],
                    nextTrack: this.playlist[nextIdx],
                    offset: Math.max(0, cycleSec - acc)
                };
            }
            acc += dur;
        }
        return {
            index: 0,
            track: this.playlist[0],
            nextTrack: this.playlist[1 % this.playlist.length],
            offset: 0
        };
    }

    _syncMetadataOnly() {
        const pos = this.getLivePosition();
        if (!pos) return;
        if (this.isPlaying && this.currentTrack) return;
        const changed = !this.currentTrack || this.currentTrack.file !== pos.track.file;
        this.currentTrack = pos.track;
        this.nextTrack = pos.nextTrack;
        if (changed && this.onTrackChange) {
            const startedAt = Math.floor(Date.now() / 1000 - pos.offset);
            this.onTrackChange({
                title: pos.track.title,
                artist: pos.track.artist,
                duration: pos.track.duration,
                started_at: startedAt
            });
        }
    }

    _trackUrl(file) {
        const encoded = String(file).split('/').map(encodeURIComponent).join('/');
        return `${this.basePath}${encoded}`;
    }

    _playTrackAt(index, initialOffset = 0, autoPlay = true) {
        if (!this.playlist.length || !this.audio) return;
        this._cancelCrossfade();

        const track = this.playlist[index];
        const nextTrack = this.playlist[(index + 1) % this.playlist.length];
        this.currentTrackIndex = index;
        this.currentTrack = track;
        this.nextTrack = nextTrack;
        this.prefetchedFile = null;

        const startedAt = Math.floor(Date.now() / 1000 - initialOffset);
        if (this.onTrackChange) {
            this.onTrackChange({
                title: track.title,
                artist: track.artist,
                duration: track.duration,
                started_at: startedAt
            });
        }
        if (this.onLoadStart) this.onLoadStart();
        if (this.onBufferingChange) this.onBufferingChange(true);

        const targetUrl = this._trackUrl(track.file);
        const token = ++this._loadToken;

        this.audio.onloadedmetadata = () => {
            this.audio.onloadedmetadata = null;
            if (token !== this._loadToken) return;
            let seekTarget = initialOffset;
            if (initialOffset > 1.0) {
                const fresh = this.getLivePosition();
                if (fresh && fresh.track.file === track.file) {
                    seekTarget = fresh.offset + 0.15;
                }
            }
            try {
                if (seekTarget > 1.0 && Number.isFinite(this.audio.duration) && seekTarget < this.audio.duration - 1) {
                    this.audio.currentTime = seekTarget;
                }
            } catch {}
            if (autoPlay && this.shouldBePlaying && this.audio.paused) {
                this.audio.play().catch(() => {});
            }
        };

        this.audio.src = targetUrl;
        this.audio.load();
        if (autoPlay && this.shouldBePlaying) {
            this.audio.play().catch(() => {});
        }
    }

    _loadLivePosition(autoPlay = true) {
        const pos = this.getLivePosition();
        if (!pos || !this.audio) return;
        this._playTrackAt(pos.index, pos.offset, autoPlay);
    }

    play() {
        this._ensureAudioElement();
        this.resumeContext();
        if (this.shouldBePlaying && this.audio && !this.audio.paused && !this.audio.ended) {
            return;
        }
        this.shouldBePlaying = true;
        if (this.isOffline && this.offlinePlaylist.length) {
            this.audio.play().catch(() => {});
        } else {
            this._loadLivePosition(true);
        }
        this._startStatsTicker();
    }

    pause() {
        this.shouldBePlaying = false;
        this.isPlaying = false;
        this._loadToken++;
        clearTimeout(this._stallTimer);
        this._cancelCrossfade();
        if (this.audio) {
            this.audio.onloadedmetadata = null;
            this.audio.pause();
        }
        if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            try { navigator.mediaSession.playbackState = 'paused'; } catch {}
        }
        if (this.onBufferingChange) this.onBufferingChange(false);
        this._stopStatsTicker();
    }

    reconnect() {
        this.shouldBePlaying = true;
        if (this.isOffline) {
            if (this.audio) this.audio.play().catch(() => {});
        } else {
            this._loadLivePosition(true);
        }
    }

    setVolume(val) {
        this.volume = Math.min(1, Math.max(0, Number(val)));
        if (this.audio) this.audio.volume = this.volume;
    }

    setQuality(q) {
        this.currentQuality = q === '192' ? '192' : '320';
        if (this.onQualityChange) this.onQualityChange(this.currentQuality);
    }

    async selectAudioOutput() {
        if (!navigator.mediaDevices || typeof navigator.mediaDevices.selectAudioOutput !== 'function') return;
        try {
            const dev = await navigator.mediaDevices.selectAudioOutput();
            if (this.audio && typeof this.audio.setSinkId === 'function') {
                await this.audio.setSinkId(dev.deviceId);
                this.currentOutputDevice = dev;
                if (this.onAudioOutputChange) this.onAudioOutputChange(dev);
            }
        } catch {}
    }

    getAudioData() {
        if (this.analyser && this.dataArray) {
            this.analyser.getByteFrequencyData(this.dataArray);
            return this.dataArray;
        }
        if (this.isPlaying) {
            if (!this._mobileBins) this._mobileBins = new Uint8Array(64);
            const t = Date.now() * 0.004;
            for (let i = 0; i < 64; i++) {
                const wave = Math.sin(t + i * 0.35) * 0.5 + Math.cos(t * 1.3 - i * 0.18) * 0.5;
                this._mobileBins[i] = Math.max(18, Math.min(220, Math.floor((wave * 0.5 + 0.5) * 165 * (1 - i / 95))));
            }
            return this._mobileBins;
        }
        return null;
    }

    _startStatsTicker() {
        this._stopStatsTicker();
        const emit = () => {
            if (this.onNetworkStats) {
                this.onNetworkStats({
                    total: this.sessionTotalBytes,
                    totalBytes: this.sessionTotalBytes,
                    speed: 16000,
                    bitrate: 128,
                    buffered: this.audio?.buffered?.length ? 10 : 0
                });
            }
        };
        emit();
        this._statsInterval = setInterval(() => {
            if (!this.isPlaying) return;
            this.sessionTotalBytes += 16000; // 128 kbps AAC HQ = 16 KB/s
            emit();
        }, 1000);
    }

    _stopStatsTicker() {
        if (this._statsInterval) {
            clearInterval(this._statsInterval);
            this._statsInterval = null;
        }
    }

    // Offline Mode Helpers
    playOffline(tracks) {
        this.isOffline = true;
        this.offlinePlaylist = Array.isArray(tracks) ? tracks : [];
        this.offlineIndex = 0;
        this.shouldBePlaying = true;
        this._playOfflineIndex(0);
    }

    _playOfflineIndex(idx) {
        if (!this.offlinePlaylist.length) return;
        this._cancelCrossfade();
        this.offlineIndex = (idx + this.offlinePlaylist.length) % this.offlinePlaylist.length;
        const item = this.offlinePlaylist[this.offlineIndex];
        if (this.onTrackChange) {
            this.onTrackChange({
                title: item.title,
                artist: item.artist,
                duration: item.duration || 0,
                started_at: Math.floor(Date.now() / 1000)
            });
        }
        this._ensureAudioElement();
        this.audio.onloadedmetadata = null;
        this.audio.src = item.blobUrl || item.download_url || this._trackUrl(item.file);
        this.audio.load();
        this.audio.play().catch(() => {});
    }

    playNextOffline() {
        this._playOfflineIndex(this.offlineIndex + 1);
    }

    playPrevOffline() {
        this._playOfflineIndex(this.offlineIndex - 1);
    }

    switchToLive() {
        this.isOffline = false;
        if (this.shouldBePlaying) this._loadLivePosition(true);
        else this._syncMetadataOnly();
    }
}();
