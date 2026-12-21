// Serverless Mathematical UTC Sync RadioEngine for SERGRadio (Zero Hugging Face, 24/7 Always-On)
// Hardened against iOS/Android background stops:
//  - Skips WebAudio createMediaElementSource on mobile so OS media pipeline never suspends on lock screen
//  - Reuses a single <audio> element across tracks + prefetches next segment 15s before end
//  - Recovers automatically on stalled, unexpected pause, and visibilitychange

const IS_MOBILE = typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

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
        this.sessionTotalBytes = 0;
    }

    async init() {
        if (this._initialized) return;
        this._initialized = true;

        try {
            const res = await fetch(`${this.basePath}playlist.json?v=3`);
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
            this._syncMetadataOnly();
        }, 3000);

        if (this.onQualityChange) this.onQualityChange(this.currentQuality);
    }

    _bindGlobalRecovery() {
        if (typeof document !== 'undefined') {
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible' && this.shouldBePlaying && this.audio) {
                    if (this.audio.paused || this.audio.ended) {
                        this._loadLivePosition(true);
                    }
                }
            });
        }
        if (typeof window !== 'undefined') {
            window.addEventListener('online', () => {
                if (this.shouldBePlaying) this._loadLivePosition(true);
            });
        }
        if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
            try {
                navigator.mediaSession.setActionHandler('play', () => this.play());
                navigator.mediaSession.setActionHandler('pause', () => this.pause());
            } catch {}
        }
    }

    _ensureAudioElement() {
        if (this.audio) return;
        const audio = new Audio();
        audio.crossOrigin = 'anonymous';
        audio.preload = 'auto';
        audio.setAttribute('playsinline', '');
        audio.volume = this.volume;

        audio.addEventListener('waiting', () => {
            if (this.shouldBePlaying && this.onBufferingChange) this.onBufferingChange(true);
        });
        audio.addEventListener('stalled', () => {
            if (!this.shouldBePlaying) return;
            clearTimeout(this._stallTimer);
            this._stallTimer = setTimeout(() => {
                if (this.shouldBePlaying && (this.audio.readyState < 3 || this.audio.paused)) {
                    this._loadLivePosition(true);
                }
            }, 4000);
        });
        audio.addEventListener('playing', () => {
            clearTimeout(this._stallTimer);
            this.isPlaying = true;
            if (this.onBufferingChange) this.onBufferingChange(false);
            if (this.onPlay) this.onPlay();
        });
        audio.addEventListener('timeupdate', () => {
            if (!this.shouldBePlaying || !this.nextTrack) return;
            if (Number.isFinite(audio.duration) && audio.duration - audio.currentTime <= 15) {
                this._prefetchNext(this.nextTrack.file);
            }
        });
        audio.addEventListener('pause', () => {
            if (!this.shouldBePlaying) {
                this.isPlaying = false;
            } else if (!audio.ended && !audio.error) {
                setTimeout(() => {
                    if (this.shouldBePlaying && audio.paused && !audio.ended) {
                        audio.play().catch(() => {});
                    }
                }, 400);
            }
        });
        audio.addEventListener('ended', () => {
            if (!this.shouldBePlaying) return;
            this._loadLivePosition(true);
        });
        audio.addEventListener('error', () => {
            if (!this.shouldBePlaying) return;
            setTimeout(() => {
                if (this.shouldBePlaying) this._loadLivePosition(true);
            }, 1500);
        });

        this.audio = audio;
    }

    _prefetchNext(file) {
        if (!file || this.prefetchedFile === file) return;
        this.prefetchedFile = file;
        if (!this.prefetchAudio) {
            this.prefetchAudio = new Audio();
            this.prefetchAudio.crossOrigin = 'anonymous';
            this.prefetchAudio.preload = 'auto';
        }
        this.prefetchAudio.src = this._trackUrl(file);
        this.prefetchAudio.load();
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

    getLivePosition(nowMs = Date.now()) {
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

    _loadLivePosition(autoPlay = true) {
        const pos = this.getLivePosition();
        if (!pos || !this.audio) return;

        this.currentTrackIndex = pos.index;
        this.currentTrack = pos.track;
        this.nextTrack = pos.nextTrack;

        const startedAt = Math.floor(Date.now() / 1000 - pos.offset);
        if (this.onTrackChange) {
            this.onTrackChange({
                title: pos.track.title,
                artist: pos.track.artist,
                duration: pos.track.duration,
                started_at: startedAt
            });
        }
        if (this.onLoadStart) this.onLoadStart();
        if (this.onBufferingChange) this.onBufferingChange(true);

        const targetUrl = this._trackUrl(pos.track.file);
        const targetOffset = pos.offset;

        const seekAndPlay = () => {
            try {
                if (Number.isFinite(this.audio.duration) && targetOffset < this.audio.duration - 1) {
                    this.audio.currentTime = targetOffset;
                }
            } catch {}
            if (autoPlay && this.shouldBePlaying) {
                this.audio.play().catch(() => {});
            }
        };

        this.audio.onloadedmetadata = () => {
            this.audio.onloadedmetadata = null;
            seekAndPlay();
        };
        this.audio.src = targetUrl;
        this.audio.load();
    }

    play() {
        this._ensureAudioElement();
        this.resumeContext();
        this.shouldBePlaying = true;
        this._loadLivePosition(true);
        this._startStatsTicker();
    }

    pause() {
        this.shouldBePlaying = false;
        this.isPlaying = false;
        clearTimeout(this._stallTimer);
        if (this.audio) this.audio.pause();
        if (this.onBufferingChange) this.onBufferingChange(false);
        this._stopStatsTicker();
    }

    reconnect() {
        this.shouldBePlaying = true;
        this._loadLivePosition(true);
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
}();
