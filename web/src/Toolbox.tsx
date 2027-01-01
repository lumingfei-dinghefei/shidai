import { useRef, useState, type ReactNode } from "react";
import {
  Clapperboard,
  FileImage,
  Film,
  Images,
  Music,
  Scissors,
  Shrink,
  type LucideIcon,
} from "lucide-react";
import { GIFEncoder, quantize, applyPalette } from "gifenc";
import { extractMp3FromBlob, fmtBytes, saveBlob } from "./lib";

// ---------- shared bits ----------

function ToolCard(props: {
  icon: LucideIcon;
  title: string;
  desc: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const Icon = props.icon;
  return (
    <section className="overflow-hidden rounded-3xl border-2 border-[var(--ink)] bg-[var(--surface)]">
      <button
        type="button"
        onClick={props.onToggle}
        aria-expanded={props.open}
        className="flex w-full items-center gap-3 px-4 py-4 text-left"
      >
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border-2 border-[var(--ink)] bg-[var(--theme-soft)]">
          <Icon size={22} strokeWidth={2.2} aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-base font-bold text-[var(--text)]">{props.title}</span>
          <span className="block text-sm text-[var(--dim)]">{props.desc}</span>
        </span>
        <span aria-hidden className="text-lg font-bold text-[var(--dim)]">
          {props.open ? "−" : "+"}
        </span>
      </button>
      {props.open && <div className="border-t border-[var(--border)] px-4 py-4">{props.children}</div>}
    </section>
  );
}

function FilePick(props: {
  label: string;
  accept: string;
  multiple?: boolean;
  fileName: string;
  onPick: (files: File[]) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <div>
      <input
        ref={ref}
        type="file"
        accept={props.accept}
        multiple={props.multiple}
        aria-label={props.label}
        className="hidden"
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          if (files.length) props.onPick(files);
          e.target.value = "";
        }}
      />
      <button
        type="button"
        onClick={() => ref.current?.click()}
        className="w-full rounded-2xl border-2 border-dashed border-[var(--ink)] bg-[var(--bg)] px-4 py-4 text-sm font-semibold text-[var(--text)]"
      >
        {props.fileName ? `已选：${props.fileName}（点这里换一个）` : props.label}
      </button>
    </div>
  );
}

function RunButton(props: { label: string; busy: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      disabled={props.busy || props.disabled}
      onClick={props.onClick}
      className="mt-3 w-full rounded-full bg-[var(--ink)] px-4 py-3 text-base font-bold text-white disabled:opacity-40"
    >
      {props.busy ? "处理中…" : props.label}
    </button>
  );
}

function StatusLine({ text, error }: { text: string; error?: boolean }) {
  if (!text) return null;
  return (
    <p role="status" className={`mt-3 text-sm ${error ? "text-[var(--danger)]" : "text-[var(--dim)]"}`}>
      {text}
    </p>
  );
}

function ResultBox(props: { blob: Blob; filename: string; previewUrl?: string; previewAlt?: string }) {
  return (
    <div className="mt-3 rounded-2xl bg-[var(--bg)] p-3">
      {props.previewUrl && (
        <img src={props.previewUrl} alt={props.previewAlt ?? "处理结果预览"} className="mb-3 max-h-64 w-full rounded-xl object-contain" />
      )}
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 truncate text-sm text-[var(--dim)]">
          {props.filename} · {fmtBytes(props.blob.size)}
        </span>
        <button
          type="button"
          onClick={() => saveBlob(props.blob, props.filename)}
          className="shrink-0 rounded-full bg-[var(--theme)] px-5 py-2 text-sm font-bold text-[var(--ink)]"
        >
          保存到手机
        </button>
      </div>
    </div>
  );
}

function NumField(props: {
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  onChange: (n: number) => void;
}) {
  return (
    <label className="flex flex-1 flex-col gap-1 text-sm text-[var(--dim)]">
      {props.label}
      <input
        type="number"
        aria-label={props.label}
        value={props.value}
        min={props.min}
        max={props.max}
        step={props.step ?? 1}
        onChange={(e) => props.onChange(Number(e.target.value))}
        className="w-full rounded-xl border-2 border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)]"
      />
    </label>
  );
}

function ChoiceRow<T extends string | number>(props: {
  label: string;
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (v: T) => void;
}) {
  return (
    <div className="mt-3">
      <span className="text-sm text-[var(--dim)]">{props.label}</span>
      <div className="mt-1 flex flex-wrap gap-2">
        {props.options.map((o) => (
          <button
            key={String(o.value)}
            type="button"
            aria-pressed={props.value === o.value}
            onClick={() => props.onChange(o.value)}
            className={`rounded-full border-2 px-4 py-2 text-sm font-semibold ${
              props.value === o.value
                ? "border-[var(--ink)] bg-[var(--theme)] text-[var(--ink)]"
                : "border-[var(--border)] bg-[var(--surface)] text-[var(--dim)]"
            }`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

// ---------- video helpers ----------

async function loadVideo(file: File): Promise<{ video: HTMLVideoElement; url: string }> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.src = url;
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  await new Promise<void>((resolve, reject) => {
    video.onloadedmetadata = () => resolve();
    video.onerror = () => reject(new Error("这个视频文件浏览器读不了，换 MP4 试试。"));
  });
  return { video, url };
}

function seekTo(video: HTMLVideoElement, time: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      video.removeEventListener("seeked", done);
      resolve();
    };
    video.addEventListener("seeked", done);
    video.currentTime = Math.min(Math.max(time, 0), Math.max(video.duration - 0.05, 0));
    setTimeout(done, 1500);
  });
}

function scaledSize(vw: number, vh: number, maxW: number): { w: number; h: number } {
  const scale = Math.min(1, maxW / vw);
  return { w: Math.max(2, Math.round((vw * scale) / 2) * 2), h: Math.max(2, Math.round((vh * scale) / 2) * 2) };
}

const yieldUi = () => new Promise((r) => setTimeout(r, 0));

// ---------- 转 GIF ----------

function GifTool() {
  const [file, setFile] = useState<File | null>(null);
  const [start, setStart] = useState(0);
  const [duration, setDuration] = useState(3);
  const [fps, setFps] = useState(10);
  const [width, setWidth] = useState(360);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [result, setResult] = useState<{ blob: Blob; url: string } | null>(null);

  async function run() {
    if (!file) return;
    setBusy(true);
    setError(false);
    setResult(null);
    try {
      const { video, url } = await loadVideo(file);
      const { w, h } = scaledSize(video.videoWidth, video.videoHeight, width);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) throw new Error("浏览器不支持 Canvas。");
      const frames = Math.max(1, Math.min(150, Math.round(duration * fps)));
      const gif = GIFEncoder();
      for (let i = 0; i < frames; i++) {
        await seekTo(video, start + i / fps);
        ctx2d.drawImage(video, 0, 0, w, h);
        const { data } = ctx2d.getImageData(0, 0, w, h);
        const palette = quantize(data, 256);
        const index = applyPalette(data, palette);
        gif.writeFrame(index, w, h, { palette, delay: Math.round(1000 / fps) });
        setStatus(`正在截帧 ${i + 1}/${frames}…`);
        if (i % 5 === 0) await yieldUi();
      }
      gif.finish();
      const blob = new Blob([gif.bytes()], { type: "image/gif" });
      URL.revokeObjectURL(url);
      setResult({ blob, url: URL.createObjectURL(blob) });
      setStatus("做好了，点保存到手机。");
    } catch (e) {
      setError(true);
      setStatus(e instanceof Error ? e.message : "转 GIF 失败，换个视频试试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <FilePick label="选择视频文件" accept="video/*" fileName={file?.name ?? ""} onPick={(f) => setFile(f[0] ?? null)} />
      <div className="mt-3 flex gap-3">
        <NumField label="开始秒数" value={start} min={0} step={0.5} onChange={setStart} />
        <NumField label="时长（秒，最多10）" value={duration} min={1} max={10} step={0.5} onChange={(n) => setDuration(Math.min(10, Math.max(1, n || 1)))} />
      </div>
      <ChoiceRow label="帧率" value={fps} onChange={setFps} options={[{ value: 8, label: "8 帧/秒" }, { value: 10, label: "10 帧/秒" }, { value: 15, label: "15 帧/秒" }]} />
      <ChoiceRow label="宽度" value={width} onChange={setWidth} options={[{ value: 240, label: "240px 小" }, { value: 360, label: "360px" }, { value: 480, label: "480px 清晰" }]} />
      <RunButton label="转成 GIF" busy={busy} disabled={!file} onClick={run} />
      <StatusLine text={status} error={error} />
      {result && <ResultBox blob={result.blob} filename="拾袋动图.gif" previewUrl={result.url} previewAlt="生成的 GIF 动图" />}
    </div>
  );
}

// ---------- 提取音频 ----------

function AudioTool() {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [result, setResult] = useState<Blob | null>(null);

  async function run() {
    if (!file) return;
    setBusy(true);
    setError(false);
    setResult(null);
    try {
      setStatus("正在读取声音…");
      const mp3 = await extractMp3FromBlob(file, (pct) => setStatus(`正在编码 MP3 ${pct}%…`));
      setResult(mp3);
      setStatus("提取好了，点保存到手机。");
    } catch {
      setError(true);
      setStatus("这个文件提取不了声音——浏览器解不开它的编码，换 MP4/MOV 试试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <FilePick label="选择视频或音频文件" accept="video/*,audio/*" fileName={file?.name ?? ""} onPick={(f) => setFile(f[0] ?? null)} />
      <RunButton label="提取成 MP3" busy={busy} disabled={!file} onClick={run} />
      <StatusLine text={status} error={error} />
      {result && <ResultBox blob={result} filename="拾袋音频.mp3" />}
    </div>
  );
}

// ---------- 视频压缩 / 截取片段（MediaRecorder 实时重录） ----------

async function recordVideo(
  file: File,
  opts: { start: number; end: number; maxW: number; bitrate: number; onProgress: (pct: number) => void },
): Promise<Blob> {
  const { video, url } = await loadVideo(file);
  const end = Math.min(opts.end, video.duration);
  const { w, h } = scaledSize(video.videoWidth, video.videoHeight, opts.maxW);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx2d = canvas.getContext("2d");
  if (!ctx2d) throw new Error("浏览器不支持 Canvas。");
  const stream = canvas.captureStream(30);
  // Route audio into the recording without playing it out loud.
  let actx: AudioContext | null = null;
  try {
    actx = new AudioContext();
    const source = actx.createMediaElementSource(video);
    const dest = actx.createMediaStreamDestination();
    const mute = actx.createGain();
    mute.gain.value = 0;
    source.connect(dest);
    source.connect(mute);
    mute.connect(actx.destination);
    for (const track of dest.stream.getAudioTracks()) stream.addTrack(track);
    video.muted = false;
  } catch {
    video.muted = true;
  }
  const mime = ["video/mp4", "video/webm;codecs=vp9,opus", "video/webm"].find((m) =>
    typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m),
  );
  if (!mime) throw new Error("这个浏览器不支持录制视频，压缩/截取用不了。");
  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: opts.bitrate });
  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  const stopped = new Promise<void>((resolve) => (recorder.onstop = () => resolve()));

  await seekTo(video, opts.start);
  recorder.start(250);
  await video.play();
  const total = Math.max(end - opts.start, 0.1);
  await new Promise<void>((resolve) => {
    const tick = () => {
      ctx2d.drawImage(video, 0, 0, w, h);
      opts.onProgress(Math.min(100, Math.round(((video.currentTime - opts.start) / total) * 100)));
      if (video.currentTime >= end || video.ended) resolve();
      else requestAnimationFrame(tick);
    };
    tick();
  });
  video.pause();
  recorder.stop();
  await stopped;
  if (actx) await actx.close().catch(() => undefined);
  URL.revokeObjectURL(url);
  return new Blob(chunks, { type: mime.split(";")[0] });
}

function CompressTool() {
  const [file, setFile] = useState<File | null>(null);
  const [quality, setQuality] = useState("balanced");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [result, setResult] = useState<Blob | null>(null);
  const presets: Record<string, { maxW: number; bitrate: number; label: string }> = {
    clear: { maxW: 1280, bitrate: 2_500_000, label: "清晰 720p" },
    balanced: { maxW: 854, bitrate: 1_200_000, label: "均衡 480p" },
    small: { maxW: 640, bitrate: 600_000, label: "省流量 360p" },
  };

  async function run() {
    if (!file) return;
    setBusy(true);
    setError(false);
    setResult(null);
    try {
      const preset = presets[quality] ?? presets.balanced;
      if (!preset) throw new Error("档位不对。");
      setStatus("正在压缩（按视频时长实时进行，别切后台）…");
      const blob = await recordVideo(file, {
        start: 0,
        end: Number.POSITIVE_INFINITY,
        maxW: preset.maxW,
        bitrate: preset.bitrate,
        onProgress: (pct) => setStatus(`正在压缩 ${pct}%（别切后台）…`),
      });
      setResult(blob);
      setStatus(`压好了：原 ${fmtBytes(file.size)} → ${fmtBytes(blob.size)}。`);
    } catch (e) {
      setError(true);
      setStatus(e instanceof Error ? e.message : "压缩失败，换个视频试试。");
    } finally {
      setBusy(false);
    }
  }

  const ext = result?.type.includes("mp4") ? "mp4" : "webm";
  return (
    <div>
      <FilePick label="选择视频文件" accept="video/*" fileName={file?.name ?? ""} onPick={(f) => setFile(f[0] ?? null)} />
      <ChoiceRow
        label="清晰度档位"
        value={quality}
        onChange={setQuality}
        options={Object.entries(presets).map(([value, p]) => ({ value, label: p.label }))}
      />
      <RunButton label="开始压缩" busy={busy} disabled={!file} onClick={run} />
      <StatusLine text={status} error={error} />
      {result && <ResultBox blob={result} filename={`拾袋压缩.${ext}`} />}
    </div>
  );
}

function ClipTool() {
  const [file, setFile] = useState<File | null>(null);
  const [start, setStart] = useState(0);
  const [end, setEnd] = useState(10);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [result, setResult] = useState<Blob | null>(null);

  async function run() {
    if (!file) return;
    if (end <= start) {
      setError(true);
      setStatus("结束时间要比开始时间大。");
      return;
    }
    setBusy(true);
    setError(false);
    setResult(null);
    try {
      const blob = await recordVideo(file, {
        start,
        end,
        maxW: 1280,
        bitrate: 2_500_000,
        onProgress: (pct) => setStatus(`正在截取 ${pct}%（别切后台）…`),
      });
      setResult(blob);
      setStatus("截好了，点保存到手机。");
    } catch (e) {
      setError(true);
      setStatus(e instanceof Error ? e.message : "截取失败，换个视频试试。");
    } finally {
      setBusy(false);
    }
  }

  const ext = result?.type.includes("mp4") ? "mp4" : "webm";
  return (
    <div>
      <FilePick label="选择视频文件" accept="video/*" fileName={file?.name ?? ""} onPick={(f) => setFile(f[0] ?? null)} />
      <div className="mt-3 flex gap-3">
        <NumField label="开始（秒）" value={start} min={0} step={0.5} onChange={setStart} />
        <NumField label="结束（秒）" value={end} min={0} step={0.5} onChange={setEnd} />
      </div>
      <RunButton label="截取这一段" busy={busy} disabled={!file} onClick={run} />
      <StatusLine text={status} error={error} />
      {result && <ResultBox blob={result} filename={`拾袋片段.${ext}`} />}
    </div>
  );
}

// ---------- 提取封面帧 ----------

function CoverTool() {
  const [file, setFile] = useState<File | null>(null);
  const [time, setTime] = useState(1);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [result, setResult] = useState<{ blob: Blob; url: string } | null>(null);

  async function run() {
    if (!file) return;
    setBusy(true);
    setError(false);
    try {
      const { video, url } = await loadVideo(file);
      await seekTo(video, time);
      const canvas = document.createElement("canvas");
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) throw new Error("浏览器不支持 Canvas。");
      ctx2d.drawImage(video, 0, 0);
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
      URL.revokeObjectURL(url);
      if (!blob) throw new Error("截帧失败。");
      setResult({ blob, url: URL.createObjectURL(blob) });
      setStatus(`截好了（视频共 ${video.duration.toFixed(1)} 秒）。`);
    } catch (e) {
      setError(true);
      setStatus(e instanceof Error ? e.message : "截帧失败。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <FilePick label="选择视频文件" accept="video/*" fileName={file?.name ?? ""} onPick={(f) => setFile(f[0] ?? null)} />
      <div className="mt-3 flex gap-3">
        <NumField label="截第几秒的画面" value={time} min={0} step={0.5} onChange={setTime} />
      </div>
      <RunButton label="截这一帧" busy={busy} disabled={!file} onClick={run} />
      <StatusLine text={status} error={error} />
      {result && <ResultBox blob={result.blob} filename="拾袋封面.jpg" previewUrl={result.url} previewAlt="截取的封面帧" />}
    </div>
  );
}

// ---------- 拼长图 ----------

async function loadImage(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.src = url;
  await img.decode();
  return img;
}

function StitchTool() {
  const [files, setFiles] = useState<File[]>([]);
  const [gap, setGap] = useState(0);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [result, setResult] = useState<{ blob: Blob; url: string } | null>(null);

  async function run() {
    if (files.length < 2) return;
    setBusy(true);
    setError(false);
    try {
      const imgs: HTMLImageElement[] = [];
      for (const f of files) imgs.push(await loadImage(f));
      const width = Math.min(1600, Math.max(...imgs.map((i) => i.naturalWidth)));
      const heights = imgs.map((i) => Math.round((i.naturalHeight * width) / i.naturalWidth));
      const totalH = heights.reduce((a, b) => a + b, 0) + gap * (imgs.length - 1);
      if (totalH > 30000) throw new Error("拼出来太长了（超过 30000px），少选几张或先压缩。");
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = totalH;
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) throw new Error("浏览器不支持 Canvas。");
      ctx2d.fillStyle = "#ffffff";
      ctx2d.fillRect(0, 0, width, totalH);
      let y = 0;
      imgs.forEach((img, i) => {
        const h = heights[i] ?? 0;
        ctx2d.drawImage(img, 0, y, width, h);
        y += h + gap;
      });
      const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
      if (!blob) throw new Error("拼图失败。");
      setResult({ blob, url: URL.createObjectURL(blob) });
      setStatus(`拼好了，${width}×${totalH}px。`);
    } catch (e) {
      setError(true);
      setStatus(e instanceof Error ? e.message : "拼图失败，换几张图试试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <FilePick
        label="选择多张图片（按选的顺序从上往下拼）"
        accept="image/*"
        multiple
        fileName={files.length ? `${files.length} 张图片` : ""}
        onPick={setFiles}
      />
      <div className="mt-3 flex gap-3">
        <NumField label="图片间隔（px）" value={gap} min={0} max={100} onChange={setGap} />
      </div>
      <RunButton label="拼成长图" busy={busy} disabled={files.length < 2} onClick={run} />
      <StatusLine text={status} error={error} />
      {result && <ResultBox blob={result.blob} filename="拾袋长图.jpg" previewUrl={result.url} previewAlt="拼好的长图" />}
    </div>
  );
}

// ---------- 图片转换 ----------

function ConvertTool() {
  const [file, setFile] = useState<File | null>(null);
  const [format, setFormat] = useState("image/jpeg");
  const [quality, setQuality] = useState(85);
  const [scale, setScale] = useState(100);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState(false);
  const [result, setResult] = useState<{ blob: Blob; url: string } | null>(null);

  async function run() {
    if (!file) return;
    setBusy(true);
    setError(false);
    try {
      const img = await loadImage(file);
      const w = Math.max(1, Math.round((img.naturalWidth * scale) / 100));
      const h = Math.max(1, Math.round((img.naturalHeight * scale) / 100));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) throw new Error("浏览器不支持 Canvas。");
      if (format === "image/jpeg") {
        ctx2d.fillStyle = "#ffffff";
        ctx2d.fillRect(0, 0, w, h);
      }
      ctx2d.drawImage(img, 0, 0, w, h);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, format, quality / 100),
      );
      if (!blob) throw new Error("这个格式浏览器转不了，换 JPG 试试。");
      setResult({ blob, url: URL.createObjectURL(blob) });
      setStatus(`转好了：原 ${fmtBytes(file.size)} → ${fmtBytes(blob.size)}（${w}×${h}px）。`);
    } catch (e) {
      setError(true);
      setStatus(e instanceof Error ? e.message : "转换失败，换张图试试。");
    } finally {
      setBusy(false);
    }
  }

  const ext = format === "image/png" ? "png" : format === "image/webp" ? "webp" : "jpg";
  return (
    <div>
      <FilePick label="选择图片" accept="image/*" fileName={file?.name ?? ""} onPick={(f) => setFile(f[0] ?? null)} />
      <ChoiceRow
        label="转成格式"
        value={format}
        onChange={setFormat}
        options={[
          { value: "image/jpeg", label: "JPG" },
          { value: "image/png", label: "PNG" },
          { value: "image/webp", label: "WebP" },
        ]}
      />
      <div className="mt-3 flex gap-3">
        <NumField label="质量（1-100）" value={quality} min={1} max={100} onChange={(n) => setQuality(Math.min(100, Math.max(1, n || 85)))} />
        <NumField label="尺寸缩放 %" value={scale} min={10} max={100} onChange={(n) => setScale(Math.min(100, Math.max(10, n || 100)))} />
      </div>
      <RunButton label="转换图片" busy={busy} disabled={!file} onClick={run} />
      <StatusLine text={status} error={error} />
      {result && <ResultBox blob={result.blob} filename={`拾袋图片.${ext}`} previewUrl={result.url} previewAlt="转换后的图片" />}
    </div>
  );
}

// ---------- toolbox root ----------

const TOOLS: Array<{ id: string; icon: LucideIcon; title: string; desc: string; body: () => ReactNode }> = [
  { id: "gif", icon: Film, title: "转 GIF", desc: "视频转成动图", body: () => <GifTool /> },
  { id: "audio", icon: Music, title: "提取音频", desc: "把视频里的声音存成 MP3", body: () => <AudioTool /> },
  { id: "compress", icon: Shrink, title: "视频压缩", desc: "缩小体积，选清晰度档位", body: () => <CompressTool /> },
  { id: "clip", icon: Scissors, title: "截取片段", desc: "按起止时间剪一段", body: () => <ClipTool /> },
  { id: "cover", icon: Clapperboard, title: "提取封面帧", desc: "截一帧存成图片", body: () => <CoverTool /> },
  { id: "stitch", icon: Images, title: "拼长图", desc: "多张图片纵向拼成一张", body: () => <StitchTool /> },
  { id: "convert", icon: FileImage, title: "图片转换", desc: "格式转换与压缩", body: () => <ConvertTool /> },
];

export function Toolbox() {
  const [openId, setOpenId] = useState<string>("gif");
  return (
    <div>
      <h2 className="text-2xl font-extrabold text-[var(--text)]">工具箱</h2>
      <p className="mt-1 text-sm text-[var(--dim)]">
        都在你手机的浏览器里完成，不上传。实况照片的动态部分浏览器读不到，要转 GIF 请选它对应的视频文件。
      </p>
      <div className="mt-4 flex flex-col gap-3">
        {TOOLS.map((tool) => (
          <ToolCard
            key={tool.id}
            icon={tool.icon}
            title={tool.title}
            desc={tool.desc}
            open={openId === tool.id}
            onToggle={() => setOpenId(openId === tool.id ? "" : tool.id)}
          >
            {tool.body()}
          </ToolCard>
        ))}
      </div>
    </div>
  );
}
