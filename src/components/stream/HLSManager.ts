import Hls, {
  type ErrorData,
  type HlsConfig,
  type LevelSwitchedData,
  type ManifestParsedData,
  type FragLoadedData,
  type LoaderContext,
  type LoaderConfiguration,
  type LoaderCallbacks,
  Events,
  ErrorTypes,
  ErrorDetails,
} from 'hls.js';
import { HLSManagerConfig, HLSStats, QualityLevel } from './types';

export class HLSManager {
  private hls: Hls | null = null;
  private config: HLSManagerConfig;
  private failedSegmentRanges = new Map<string, { start: number; end: number; blockedUntil: number }>();
  private failedSegmentAttempts = new Map<string, number>();
  private maxRetries = 3;
  private maxFailedSegmentAttempts = 2;
  private failedSegmentCooldownMs = 2 * 60 * 1000;
  private segmentSkipLeadSeconds = 5;
  private segmentSkipBufferSeconds = 0.5;
  private postSkipSettleMs = 3000;
  private retryCount = 0;
  private playbackMonitorInterval: NodeJS.Timeout | null = null;
  private lastPlaybackTime = -1;
  private currentStats: HLSStats = { loadedBytes: 0, totalBytes: 0, currentLevel: -1 };
  private segmentSkipTimer: NodeJS.Timeout | null = null;
  private hlsLoadingStopped = false;
  private lastMediaRecoveryAt = 0;
  private skipSettleUntil = 0;

  constructor(config: HLSManagerConfig) {
    this.config = config;
  }

  initialize(): boolean {
    const video = this.config.videoRef.current;
    if (!video) return false;

    if (Hls.isSupported()) {
      this.initializeHLS();
      return true;
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      this.initializeNativeHLS();
      return true;
    }

    return false;
  }

  private initializeHLS(): void {
    const video = this.config.videoRef.current;
    if (!video) return;

    const hlsConfig: Partial<HlsConfig> = {
      debug: false,
      enableWorker: true,
      backBufferLength: 90,
      maxBufferLength: 30,
      maxMaxBufferLength: 600,
      maxBufferSize: 60 * 1000 * 1000,
      maxBufferHole: 0.5,
      // maxLoadTimeMs caps the whole segment download, not just time-to-first-byte.
      // 1080p segments are ~2.5MB, so this must leave room for slow connections.
      fragLoadPolicy: {
        default: {
          maxTimeToFirstByteMs: 10000,
          maxLoadTimeMs: 60000,
          timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
          errorRetry: { maxNumRetry: 3, retryDelayMs: 1000, maxRetryDelayMs: 8000 },
        },
      },
      // No custom loader - use default HLS.js loader
    };

    this.hls = new Hls(hlsConfig);
    this.setupEventListeners();
    this.loadStream();
  }

  private initializeNativeHLS(): void {
    const video = this.config.videoRef.current;
    if (!video) return;
    const hlsUrl = this.config.getAuthenticatedUrl(true);
    console.log('Using native HLS support:', hlsUrl);
    video.src = hlsUrl;
  }

  private setupEventListeners(): void {
    if (!this.hls) return;
    this.hls.on(Events.MANIFEST_PARSED, this.handleManifestParsed.bind(this));
    this.hls.on(Events.LEVEL_SWITCHED, this.handleLevelSwitched.bind(this));
    this.hls.on(Events.FRAG_LOADED, this.handleFragLoaded.bind(this));
    this.hls.on(Events.ERROR, this.handleError.bind(this));
    this.setupPlaybackMonitoring();
  }

  private setupPlaybackMonitoring(): void {
    if (this.playbackMonitorInterval) {
      clearInterval(this.playbackMonitorInterval);
    }
    // Check for stalls frequently
    this.playbackMonitorInterval = setInterval(() => {
      this.monitorPlaybackStall();
    }, 500);
  }

  private monitorPlaybackStall(): void {
    const video = this.config.videoRef.current;
    if (!video || !this.hls || video.paused || video.seeking) {
      if (video) this.lastPlaybackTime = video.currentTime;
      return;
    }
    
    const currentTime = video.currentTime;
    const isStalled = currentTime === this.lastPlaybackTime;
    
    if (isStalled) {
      for (const [, range] of this.failedSegmentRanges.entries()) {
        if (Date.now() > range.blockedUntil) {
          continue;
        }
        // If we are stalled within the time range of a known bad segment
        if (currentTime >= range.start - this.segmentSkipBufferSeconds && currentTime <= range.end + this.segmentSkipBufferSeconds) {
          const jumpTo = range.end + this.segmentSkipBufferSeconds;
          console.log(`🚨 Playback stalled in bad segment range (${range.start.toFixed(2)}s). Jumping to ${jumpTo.toFixed(2)}s.`);
          video.currentTime = jumpTo;
          break; // Exit after handling one jump
        }
      }
    }
    this.lastPlaybackTime = currentTime;
  }

  private handleManifestParsed(event: Events.MANIFEST_PARSED, data: ManifestParsedData): void {
    console.log('HLS manifest parsed, found', data.levels.length, 'quality levels');
    const qualities: QualityLevel[] = data.levels.map((level, index) => ({
      index,
      label: level.height ? `${level.height}p (${Math.round(level.bitrate / 1000)}k)` : `${Math.round(level.bitrate / 1000)}k`,
      height: level.height || 0,
      bitrate: Math.round(level.bitrate / 1000),
    }));
    qualities.sort((a, b) => b.height - a.height);
    this.config.onQualitiesUpdate(['auto', ...qualities.map(q => q.label)]);
    this.retryCount = 0;
  }

  private handleLevelSwitched(event: Events.LEVEL_SWITCHED, data: LevelSwitchedData): void {
    if (!this.hls) return;
    this.currentStats.currentLevel = data.level;
    this.config.onStatsUpdate({ ...this.currentStats });
  }

  private handleFragLoaded(event: Events.FRAG_LOADED, data: FragLoadedData): void {
    this.retryCount = 0;
    this.currentStats.loadedBytes += data.frag.byteLength || 0;
    this.config.onStatsUpdate({ ...this.currentStats });
  }

  private handleError(event: Events.ERROR, data: ErrorData): void {
    console.log('HLS Error:', data);

    const details = data.details as string | undefined;
    const isParsingError = data.type === ErrorTypes.MEDIA_ERROR && details === ErrorDetails.FRAG_PARSING_ERROR;
    // Timeouts mean a slow connection, not a bad segment, so they go through the generic
    // fatal path (restart loading) instead of being skipped.
    const isNetworkError = data.type === ErrorTypes.NETWORK_ERROR && data.details === ErrorDetails.FRAG_LOAD_ERROR;
    const isBufferAppendingError =
      data.type === ErrorTypes.MEDIA_ERROR &&
      (details === 'bufferAppendingError' || details === 'bufferAppendError');

    // Treat repeated fragment-level media errors as a bad segment and skip it.
    if ((isParsingError || isBufferAppendingError || (isNetworkError && data.fatal)) && data.frag) {
      const frag = data.frag;
      const segmentUrl = frag.url;
      const attemptCount = (this.failedSegmentAttempts.get(segmentUrl) || 0) + 1;
      this.failedSegmentAttempts.set(segmentUrl, attemptCount);

      if (!this.failedSegmentRanges.has(segmentUrl)) {
        const startTime = frag.start;
        const endTime = startTime + frag.duration;
        console.log(`🚫 Blacklisting segment ${frag.sn} (${startTime.toFixed(2)}s - ${endTime.toFixed(2)}s) due to ${data.details}.`);
        this.failedSegmentRanges.set(segmentUrl, {
          start: startTime,
          end: endTime,
          blockedUntil: Date.now() + this.failedSegmentCooldownMs,
        });
      } else {
        const existing = this.failedSegmentRanges.get(segmentUrl)!;
        existing.blockedUntil = Date.now() + this.failedSegmentCooldownMs;
      }

      if (isBufferAppendingError && this.hls) {
        const now = Date.now();
        if (now - this.lastMediaRecoveryAt > 1000) {
          this.lastMediaRecoveryAt = now;
          this.hls.recoverMediaError();
        }
      }

      // Give the player a brief settle window after a forced seek/skip.
      if (Date.now() < this.skipSettleUntil) {
        return;
      }

      // Escalate only after repeated failures for the same segment to avoid false positives.
      if (attemptCount >= this.maxFailedSegmentAttempts && this.hls && !this.hlsLoadingStopped) {
        console.log('🛑 Stopping HLS loading to prevent request storms');
        this.hlsLoadingStopped = true;
        this.hls.stopLoad();
        if (this.trySkipBlockedSegmentNow()) {
          this.skipSettleUntil = Date.now() + this.postSkipSettleMs;
          return;
        }
        this.startSegmentSkipTimer();
      } else if (data.fatal && this.hls && !this.hlsLoadingStopped) {
        // hls.js stops loading on fatal errors; resume so the segment gets another attempt.
        this.hls.startLoad();
      }
      return;
    } else if (data.fatal) {
      this.handleGenericFatalError(data);
    }
  }

  private handleGenericFatalError(data: ErrorData): void {
    if (!this.hls) return;
    if (this.retryCount < this.maxRetries) {
      this.retryCount++;
      switch (data.type) {
        case ErrorTypes.NETWORK_ERROR:
          this.hls.startLoad();
          break;
        case ErrorTypes.MEDIA_ERROR:
          this.hls.recoverMediaError();
          break;
      }
    } else {
      this.config.onError(`Failed to recover from ${data.type} after ${this.maxRetries} attempts.`);
    }
  }

  private loadStream(): void {
    if (!this.hls) return;
    const video = this.config.videoRef.current;
    if (!video) return;
    const hlsUrl = this.config.getAuthenticatedUrl(true);
    console.log('Loading HLS stream:', hlsUrl);
    this.hls.loadSource(hlsUrl);
    this.hls.attachMedia(video);
  }

  setQuality(quality: string): void {
    if (!this.hls) return;
    if (quality === 'auto') {
      this.hls.currentLevel = -1;
    } else {
      const qualityIndex = this.hls.levels.findIndex(level => {
        const label = level.height ? `${level.height}p (${Math.round(level.bitrate / 1000)}k)` : `${Math.round(level.bitrate / 1000)}k`;
        return label === quality;
      });
      if (qualityIndex >= 0) {
        this.hls.currentLevel = qualityIndex;
      }
    }
  }

  retry(): void {
    this.retryCount = 0;
    this.failedSegmentRanges.clear();
    this.failedSegmentAttempts.clear();
    this.hlsLoadingStopped = false;
    
    if (this.segmentSkipTimer) {
      clearInterval(this.segmentSkipTimer);
      this.segmentSkipTimer = null;
    }
    
    if (this.hls) {
      this.hls.destroy();
    }
    this.initialize();
  }

  private startSegmentSkipTimer(): void {
    if (this.segmentSkipTimer) {
      clearInterval(this.segmentSkipTimer);
    }

    this.segmentSkipTimer = setInterval(() => {
      this.checkDistanceToFailedSegments();
    }, 1000);
  }
  
  private cleanupExpiredFailedSegments(): void {
    const now = Date.now();
    for (const [segmentUrl, range] of this.failedSegmentRanges.entries()) {
      if (now > range.blockedUntil) {
        this.failedSegmentRanges.delete(segmentUrl);
      }
    }
  }

  private getActiveFailedRangesSorted(): Array<{ start: number; end: number }> {
    const now = Date.now();
    const ranges: Array<{ start: number; end: number }> = [];
    for (const range of this.failedSegmentRanges.values()) {
      if (range.blockedUntil > now) {
        ranges.push({ start: range.start, end: range.end });
      }
    }
    ranges.sort((a, b) => a.start - b.start);
    return ranges;
  }

  private computeChainedJumpTarget(ranges: Array<{ start: number; end: number }>, initialEnd: number): number {
    let chainedEnd = initialEnd;
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const range of ranges) {
        if (range.start <= chainedEnd + this.segmentSkipBufferSeconds && range.end > chainedEnd) {
          chainedEnd = range.end;
          expanded = true;
        }
      }
    }
    return chainedEnd + this.segmentSkipBufferSeconds;
  }

  private trySkipBlockedSegmentNow(): boolean {
    const video = this.config.videoRef.current;
    if (!video || !this.hls || this.failedSegmentRanges.size === 0) {
      return false;
    }

    this.cleanupExpiredFailedSegments();
    if (this.failedSegmentRanges.size === 0) {
      return false;
    }

    const activeRanges = this.getActiveFailedRangesSorted();
    if (activeRanges.length === 0) {
      return false;
    }

    const currentTime = video.currentTime;
    for (const range of activeRanges) {
      const distanceToSegment = range.start - currentTime;
      const isInsideBlockedRange =
        currentTime >= range.start - this.segmentSkipBufferSeconds &&
        currentTime <= range.end + this.segmentSkipBufferSeconds;
      const isApproachingBlockedRange =
        distanceToSegment > -this.segmentSkipBufferSeconds &&
        distanceToSegment <= this.segmentSkipLeadSeconds;

      if (!isInsideBlockedRange && !isApproachingBlockedRange) {
        continue;
      }

      const jumpTo = this.computeChainedJumpTarget(activeRanges, range.end);
      video.currentTime = jumpTo;

      if (this.hlsLoadingStopped) {
        this.hlsLoadingStopped = false;
        this.hls.startLoad(jumpTo);
      }

      if (this.segmentSkipTimer) {
        clearInterval(this.segmentSkipTimer);
        this.segmentSkipTimer = null;
      }

      return true;
    }

    return false;
  }

  private checkDistanceToFailedSegments(): void {
    const video = this.config.videoRef.current;
    if (!video || !this.hls) {
      return;
    }

    this.cleanupExpiredFailedSegments();
    if (this.failedSegmentRanges.size === 0) {
      if (this.hlsLoadingStopped) {
        this.hlsLoadingStopped = false;
        this.hls.startLoad();
      }
      if (this.segmentSkipTimer) {
        clearInterval(this.segmentSkipTimer);
        this.segmentSkipTimer = null;
      }
      return;
    }

    if (!this.trySkipBlockedSegmentNow()) {
      // Keep waiting until we approach a blocked segment or the block expires.
    }
  }

  destroy(): void {
    if (this.playbackMonitorInterval) {
      clearInterval(this.playbackMonitorInterval);
      this.playbackMonitorInterval = null;
    }
    if (this.segmentSkipTimer) {
      clearInterval(this.segmentSkipTimer);
      this.segmentSkipTimer = null;
    }
    if (this.hls) {
      this.hls.destroy();
      this.hls = null;
    }
    this.failedSegmentRanges.clear();
    this.failedSegmentAttempts.clear();
    this.hlsLoadingStopped = false;
  }

  get instance(): Hls | null {
    return this.hls;
  }
}
