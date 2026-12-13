import { drawMotionBlurTaps } from './canvas-utils.mjs';

const JPEG_QUALITY = 0.85;
const CANVAS_POOL_SIZE = 8;
const UPLOAD_BATCH_SIZE = 24;
const MAX_INFLIGHT_BATCHES = 2;

const AAC_SAMPLE_RATE = 44100;
const AAC_CHANNELS = 2;
const AAC_SAMPLES_PER_FRAME = 1024;

// Canonical ISO/IEC 14496-3 silent stereo 44.1 kHz AAC-LC raw frame (CPE zero-energy + END)
export const SILENT_AAC_STEREO_44100_FRAME = new Uint8Array([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]);
// AudioSpecificConfig: objectType=2 (AAC-LC), freqIdx=4 (44100 Hz), channelConfig=2 (stereo)
export const AAC_STEREO_44100_DESC = new Uint8Array([0x12, 0x10]);

export function computeWebCodecsBitrate(width, height, fps) {
  const refPixelsPerSec = 1080 * 1920 * 30;
  const pixelsPerSec = Math.max(1, width * height * fps);
  const scaled = Math.round((pixelsPerSec / refPixelsPerSec) * 12_000_000);
  return Math.max(6_000_000, Math.min(18_000_000, scaled));
}

export function getWebCodecsCodecCandidates(width, height, fps) {
  const highThroughput = width * height * fps > 1080 * 1920 * 35;
  return highThroughput
    ? ['avc1.4D402A', 'avc1.64002A', 'avc1.4D4029', 'avc1.640028', 'avc1.42E028']
    : ['avc1.4D4029', 'avc1.4D402A', 'avc1.640028', 'avc1.42E028', 'avc1.42E01F'];
}

/**
 * Muxes a valid 44.1 kHz stereo AAC-LC silent audio track into an mp4-muxer instance
 * so exported MP4s satisfy Instagram Reels / Stories audio-track expectations.
 */
export function muxSilentStereoAac(muxer, durationSec) {
  const totalSamples = Math.max(AAC_SAMPLES_PER_FRAME, Math.ceil(Math.max(0.1, durationSec) * AAC_SAMPLE_RATE));
  const totalAudioFrames = Math.ceil(totalSamples / AAC_SAMPLES_PER_FRAME);
  const firstMeta = {
    decoderConfig: {
      codec: 'mp4a.40.2',
      numberOfChannels: AAC_CHANNELS,
      sampleRate: AAC_SAMPLE_RATE,
      description: AAC_STEREO_44100_DESC
    }
  };

  for (let k = 0; k < totalAudioFrames; k += 1) {
    const timestampUs = Math.round((k * AAC_SAMPLES_PER_FRAME * 1_000_000) / AAC_SAMPLE_RATE);
    const nextTimestampUs = Math.round(((k + 1) * AAC_SAMPLES_PER_FRAME * 1_000_000) / AAC_SAMPLE_RATE);
    const durationUs = Math.max(1, nextTimestampUs - timestampUs);
    const meta = k === 0 ? firstMeta : undefined;

    if (typeof muxer.addAudioChunkRaw === 'function') {
      muxer.addAudioChunkRaw(SILENT_AAC_STEREO_44100_FRAME, 'key', timestampUs, durationUs, meta);
    } else if (typeof globalThis.EncodedAudioChunk !== 'undefined') {
      const chunk = new globalThis.EncodedAudioChunk({
        type: 'key',
        timestamp: timestampUs,
        duration: durationUs,
        data: SILENT_AAC_STEREO_44100_FRAME
      });
      muxer.addAudioChunk(chunk, meta);
    }
  }
  return totalAudioFrames;
}

async function resolveWebCodecsVideoConfig({ width, height, fps }) {
  if (typeof window === 'undefined' || typeof window.VideoEncoder === 'undefined' || typeof window.VideoFrame === 'undefined') {
    return null;
  }
  const bitrate = computeWebCodecsBitrate(width, height, fps);
  const candidates = getWebCodecsCodecCandidates(width, height, fps);
  const accelModes = ['prefer-hardware', 'no-preference'];

  for (const hardwareAcceleration of accelModes) {
    for (const codec of candidates) {
      const cfg = {
        codec,
        width,
        height,
        bitrate,
        framerate: fps,
        hardwareAcceleration,
        avc: { format: 'avc' }
      };
      try {
        const support = await window.VideoEncoder.isConfigSupported(cfg);
        if (support?.supported) {
          return {
            config: support.config || cfg,
            codec,
            hardwarePreferred: hardwareAcceleration === 'prefer-hardware'
          };
        }
      } catch {
        // Try next codec candidate
      }
    }
  }
  return null;
}

function throwIfAborted(abortSignal) {
  if (abortSignal?.aborted) {
    throw new DOMException('Export canceled', 'AbortError');
  }
}

async function fetchJsonOrThrow(url, init, fallbackMessage) {
  const res = await fetch(url, init);
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    throw new Error(errBody.error || `${fallbackMessage} (${res.status})`);
  }
  return res.json();
}

function packFrameBatch(frameBuffers) {
  let totalBytes = 0;
  for (const buf of frameBuffers) {
    totalBytes += 4 + buf.byteLength;
  }
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const buf of frameBuffers) {
    view.setUint32(offset, buf.byteLength, false);
    offset += 4;
    out.set(buf, offset);
    offset += buf.byteLength;
  }
  return out;
}

function createCanvasSlot(width, height) {
  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : Object.assign(document.createElement('canvas'), { width, height });
  const ctx = canvas.getContext('2d', { alpha: false });
  return { canvas, ctx, inUse: Promise.resolve() };
}

async function encodeCanvasToJpegBytes(canvas, quality = JPEG_QUALITY) {
  if (typeof canvas.convertToBlob === 'function') {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      async (blob) => {
        if (!blob) {
          reject(new Error('Failed to encode composite frame to JPEG'));
          return;
        }
        resolve(new Uint8Array(await blob.arrayBuffer()));
      },
      'image/jpeg',
      quality
    );
  });
}

async function checkServerEncoder() {
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.ok ? data : null;
  } catch {
    return null;
  }
}

function sanitizeDownloadStem(title, ratioLabel) {
  const stem = String(title || 'flyover')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const ratio = String(ratioLabel || '9x16').replace(':', 'x');
  return `${stem || 'flyover'}-ig-${ratio}.mp4`;
}

async function compositeExportFrame({
  slot,
  frameIdx,
  totalFrames,
  width,
  height,
  timeline,
  settings,
  mapScene,
  evaluateFrameFn,
  renderHudFn,
  abortSignal
}) {
  const progress = totalFrames > 1 ? frameIdx / (totalFrames - 1) : 1;
  const frameState = evaluateFrameFn(timeline, progress, settings);
  await mapScene.renderExportFrame(frameState, timeline, settings, abortSignal);
  const motionFlow = mapScene.computeCameraMotionFlow(timeline, progress, settings, evaluateFrameFn);

  slot.ctx.clearRect(0, 0, width, height);
  drawMotionBlurTaps(slot.ctx, mapScene.getCanvas(), motionFlow, width, height, { includeBaseTap: true });
  renderHudFn(slot.ctx, {
    width,
    height,
    timeline,
    frameState,
    settings,
    projectPoint: (lon, lat, ele) =>
      mapScene.project3DPoint(lon, lat, ele, frameState.camera, frameState.telemetry.ele, width, height),
    motionFlow: null,
    isExporting: true,
    clear: false
  });
}

async function maybeReportProgress(frameIdx, totalFrames, renderStartMs, verb, onProgress) {
  if (frameIdx % 8 !== 7 && frameIdx !== totalFrames - 1) return;
  const elapsedSec = Math.max(0.05, (performance.now() - renderStartMs) / 1000);
  const rate = (frameIdx + 1) / elapsedSec;
  const curFps = Math.round(rate);
  const etaSec = Math.max(0, Math.ceil((totalFrames - (frameIdx + 1)) / Math.max(1, rate)));
  onProgress({
    phase: 'rendering',
    percent: 18 + ((frameIdx + 1) / totalFrames) * 77,
    message: `${verb} frame ${frameIdx + 1} / ${totalFrames} (${curFps} fps · ~${etaSec}s left)…`
  });
  await new Promise((r) => setTimeout(r, 0));
}

function createBatchUploader(jobId, abortSignal) {
  let uploadError = null;
  let uploadChain = Promise.resolve();
  const pendingUploads = [];

  return {
    get error() {
      return uploadError;
    },
    async enqueue(chunkPromises) {
      if (chunkPromises.length === 0) return;
      while (pendingUploads.length >= MAX_INFLIGHT_BATCHES) {
        await pendingUploads[0];
        if (uploadError) throw uploadError;
      }

      const batchBuffersPromise = Promise.all(chunkPromises);
      const uploadTask = uploadChain.then(async () => {
        const buffers = await batchBuffersPromise;
        throwIfAborted(abortSignal);
        const packed = packFrameBatch(buffers);
        await fetchJsonOrThrow(
          `/api/encode/frames?jobId=${encodeURIComponent(jobId)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: packed,
            signal: abortSignal
          },
          'Frame upload failed'
        );
      });

      uploadChain = uploadTask;
      const removeTracked = (tracked) => {
        const idx = pendingUploads.indexOf(tracked);
        if (idx !== -1) pendingUploads.splice(idx, 1);
      };
      const tracked = uploadTask.then(
        () => removeTracked(tracked),
        (err) => {
          if (!uploadError) uploadError = err;
          removeTracked(tracked);
        }
      );
      pendingUploads.push(tracked);
    },
    async flush() {
      await uploadChain;
      if (uploadError) throw uploadError;
    },
    async settleQuietly() {
      await uploadChain.catch(() => {});
    }
  };
}

async function exportViaWebCodecs({
  width,
  height,
  fps,
  totalFrames,
  durationSec,
  filename,
  timeline,
  settings,
  mapScene,
  evaluateFrameFn,
  renderHudFn,
  onProgress,
  abortSignal,
  resolvedConfig = null
}) {
  const videoSetup = resolvedConfig || (await resolveWebCodecsVideoConfig({ width, height, fps }));
  if (!videoSetup) {
    throw new Error('Browser WebCodecs H.264 GPU encoding is not supported at this resolution.');
  }

  const { Muxer, ArrayBufferTarget } = await import(
    'https://cdn.jsdelivr.net/npm/mp4-muxer@5.1.4/build/mp4-muxer.mjs'
  );

  const target = new ArrayBufferTarget();
  const muxer = new Muxer({
    target,
    video: { codec: 'avc', width, height },
    audio: { codec: 'aac', numberOfChannels: AAC_CHANNELS, sampleRate: AAC_SAMPLE_RATE },
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset'
  });

  let encodeError = null;
  const encoder = new window.VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (err) => {
      encodeError = err;
    }
  });

  encoder.configure(videoSetup.config);

  const slot = createCanvasSlot(width, height);
  const frameDurationUs = Math.round(1_000_000 / fps);
  const renderStartMs = performance.now();
  const verb = videoSetup.hardwarePreferred ? 'GPU encoding' : 'WebCodecs encoding';

  try {
    for (let i = 0; i < totalFrames; i += 1) {
      throwIfAborted(abortSignal);
      if (encodeError) throw encodeError;

      await compositeExportFrame({
        slot,
        frameIdx: i,
        totalFrames,
        width,
        height,
        timeline,
        settings,
        mapScene,
        evaluateFrameFn,
        renderHudFn,
        abortSignal
      });

      const vf = new window.VideoFrame(slot.canvas, {
        timestamp: Math.round((i * 1_000_000) / fps),
        duration: frameDurationUs
      });
      encoder.encode(vf, { keyFrame: i % (fps * 2) === 0 });
      vf.close();

      while (encoder.encodeQueueSize > 8) {
        throwIfAborted(abortSignal);
        if (encodeError) throw encodeError;
        await new Promise((r) => setTimeout(r, 2));
      }

      await maybeReportProgress(i, totalFrames, renderStartMs, verb, onProgress);
    }

    onProgress({ phase: 'finalizing', percent: 96, message: 'Muxing silent stereo AAC & finalizing MP4 (+faststart)…' });
    await encoder.flush();
    if (encodeError) throw encodeError;
  } finally {
    if (encoder.state !== 'closed') {
      encoder.close();
    }
  }

  muxSilentStereoAac(muxer, durationSec);
  muxer.finalize();

  const blob = new Blob([target.buffer], { type: 'video/mp4' });
  const blobUrl = URL.createObjectURL(blob);
  onProgress({ phase: 'done', percent: 100, message: 'Instagram MP4 ready!' });

  return {
    videoUrl: blobUrl,
    downloadUrl: blobUrl,
    filename,
    width,
    height,
    fps,
    durationSec,
    frameCount: totalFrames,
    sizeBytes: blob.size,
    encoder: videoSetup.codec,
    engine: videoSetup.hardwarePreferred ? 'webcodecs-gpu' : 'webcodecs-mp4'
  };
}

async function exportViaServerFfmpeg({
  width,
  height,
  fps,
  totalFrames,
  durationSec,
  filename,
  timeline,
  settings,
  mapScene,
  evaluateFrameFn,
  renderHudFn,
  onProgress,
  abortSignal
}) {
  const { jobId } = await fetchJsonOrThrow(
    '/api/encode/start',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ width, height, fps, filename }),
      signal: abortSignal
    },
    'Failed to start encoder'
  );

  let finished = false;
  const uploader = createBatchUploader(jobId, abortSignal);
  const cancelRemoteJob = async () => {
    if (finished) return;
    await fetch(`/api/encode/cancel?jobId=${encodeURIComponent(jobId)}`, { method: 'POST' }).catch(() => {});
  };

  try {
    const pool = Array.from({ length: CANVAS_POOL_SIZE }, () => createCanvasSlot(width, height));
    const pendingJpegs = [];
    const renderStartMs = performance.now();

    for (let i = 0; i < totalFrames; i += 1) {
      throwIfAborted(abortSignal);
      if (uploader.error) throw uploader.error;

      const slot = pool[i % CANVAS_POOL_SIZE];
      await slot.inUse;

      await compositeExportFrame({
        slot,
        frameIdx: i,
        totalFrames,
        width,
        height,
        timeline,
        settings,
        mapScene,
        evaluateFrameFn,
        renderHudFn,
        abortSignal
      });

      const jpegPromise = encodeCanvasToJpegBytes(slot.canvas, JPEG_QUALITY);
      slot.inUse = jpegPromise.then(
        () => {},
        () => {}
      );
      pendingJpegs.push(jpegPromise);

      if (pendingJpegs.length >= UPLOAD_BATCH_SIZE) {
        await uploader.enqueue(pendingJpegs.splice(0, UPLOAD_BATCH_SIZE));
      }

      await maybeReportProgress(i, totalFrames, renderStartMs, 'Rendering & encoding', onProgress);
    }

    if (pendingJpegs.length > 0) {
      await uploader.enqueue(pendingJpegs.splice(0, pendingJpegs.length));
    }

    onProgress({
      phase: 'finalizing',
      percent: 96,
      message: 'Finalizing Instagram H.264 MP4 (+faststart)…'
    });

    await uploader.flush();

    const meta = await fetchJsonOrThrow(
      `/api/encode/finish?jobId=${encodeURIComponent(jobId)}`,
      { method: 'POST', signal: abortSignal },
      'Finalize failed'
    );
    finished = true;

    onProgress({ phase: 'done', percent: 100, message: 'Instagram MP4 ready!' });

    return {
      jobId: meta.jobId,
      videoUrl: meta.downloadUrl,
      downloadUrl: `${meta.downloadUrl}?download=1`,
      filename: meta.filename,
      width: meta.width,
      height: meta.height,
      fps: meta.fps,
      durationSec,
      frameCount: meta.frameCount,
      sizeBytes: meta.sizeBytes,
      encoder: meta.encoder,
      engine: 'ffmpeg-h264'
    };
  } catch (err) {
    await uploader.settleQuietly();
    await cancelRemoteJob();
    throw err;
  }
}

/**
 * Exports a deterministic 3D flyover MP4 video formatted for Instagram.
 */
export async function exportInstagramVideo({
  timeline,
  settings,
  mapScene,
  evaluateFrameFn,
  renderHudFn,
  onProgress = () => {},
  abortSignal = null
}) {
  const width = Math.floor(Number(settings.stageWidth || 1080) / 2) * 2;
  const height = Math.floor(Number(settings.stageHeight || 1920) / 2) * 2;
  const fps = Number(settings.fps || 30);
  const durationSec = Number(settings.durationSec || 30);
  const totalFrames = Math.max(15, Math.round(durationSec * fps));
  const filename = sanitizeDownloadStem(settings.title || timeline.title, settings.ratioLabel);

  mapScene.setExportMode(true);

  try {
    onProgress({ phase: 'prewarm', percent: 1, message: 'Caching 3D terrain & satellite tiles…' });
    await mapScene.prewarmRouteTiles(
      timeline,
      settings,
      evaluateFrameFn,
      (frac) => {
        onProgress({
          phase: 'prewarm',
          percent: Math.round(frac * 18),
          message: `Pre-loading 3D map tiles (${Math.round(frac * 100)}%)…`
        });
      },
      abortSignal
    );

    const commonArgs = {
      width,
      height,
      fps,
      totalFrames,
      durationSec,
      filename,
      timeline,
      settings,
      mapScene,
      evaluateFrameFn,
      renderHudFn,
      onProgress,
      abortSignal
    };

    const preferredEngine = settings.exportEngine || 'webcodecs';
    if (preferredEngine === 'webcodecs') {
      const webCodecsConfig = await resolveWebCodecsVideoConfig({ width, height, fps });
      if (webCodecsConfig) {
        return await exportViaWebCodecs({ ...commonArgs, resolvedConfig: webCodecsConfig });
      }
      const health = await checkServerEncoder();
      if (health) {
        return await exportViaServerFfmpeg(commonArgs);
      }
      throw new Error('Neither browser WebCodecs H.264 nor backend FFmpeg encoder is available.');
    }

    const health = await checkServerEncoder();
    return health ? await exportViaServerFfmpeg(commonArgs) : await exportViaWebCodecs(commonArgs);
  } finally {
    mapScene.setExportMode(false);
  }
}
