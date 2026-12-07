const fs = require("fs");
const path = require("path");
const { spawn, execFile } = require("child_process");
const { promisify } = require("util");
const sharp = require("sharp");
const ffmpegPath = require("@ffmpeg-installer/ffmpeg").path;
const ffprobePath = require("ffprobe-static").path;
const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");

const execFileAsync = promisify(execFile);

const KOREAN_VOICES = [
  {
    id: "ko-KR-InJoonNeural",
    label: "인준 (남성 · 다큐/야담 추천 · 칼박자 자막 지원)",
  },
  {
    id: "ko-KR-SunHiNeural",
    label: "선희 (여성 · 전래동화/정보 추천 · 칼박자 자막 지원)",
  },
  {
    id: "ko-KR-HyunsuMultilingualNeural",
    label: "현수 (남성 · 깊고 부드러운 수면용/에세이 추천)",
  },
  {
    id: "en-US-AndrewMultilingualNeural",
    label: "Andrew (영어권 채널 · 자연스러운 남성)",
  },
  {
    id: "en-US-AvaMultilingualNeural",
    label: "Ava (영어권 채널 · 자연스러운 여성)",
  },
];

const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi", ".m4v"]);

function isVideoFile(filePath) {
  return VIDEO_EXTS.has(path.extname(filePath || "").toLowerCase());
}

function escapeXml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function escapeAssText(str) {
  return str
    .replace(/\\/g, "\\\\")
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}")
    .replace(/\r?\n/g, "\\N");
}

function formatAssTime(sec) {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const whole = Math.floor(rem);
  const cs = Math.min(99, Math.floor((rem - whole) * 100));
  return `${h}:${String(m).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

function sanitizeFilename(name) {
  const cleaned = (name || "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "")
    .trim()
    .replace(/\s+/g, "_");
  return cleaned.slice(0, 60);
}

function runFfmpeg(args, cwd, onTimeSec) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ["-nostdin", ...args], {
      cwd: cwd || undefined,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      const str = chunk.toString();
      stderr += str;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
      if (onTimeSec) {
        const matches = str.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d+)/g);
        if (matches && matches.length > 0) {
          const last = matches[matches.length - 1];
          const m = last.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d+)/);
          if (m) {
            const sec = parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
            onTimeSec(sec);
          }
        }
      }
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg 오류 (코드 ${code}): ${stderr.slice(-500)}`));
    });
  });
}

async function getAudioDuration(filePath) {
  const { stdout } = await execFileAsync(
    ffprobePath,
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ],
    { windowsHide: true }
  );
  const val = parseFloat(stdout.trim());
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`오디오 길이를 읽을 수 없습니다: ${filePath}`);
  }
  return val;
}

/**
 * Edge TTS 음성 + 단어별 정확한 밀리초 타임스탬프(WordBoundary) 동시 추출
 */
async function synthesizeWithTimings(text, voice, rate, pitch) {
  const safeText = escapeXml(text.trim());
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const tts = new MsEdgeTTS();
    try {
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3, {
        wordBoundaryEnabled: true,
        sentenceBoundaryEnabled: false,
      });
      const { audioStream, metadataStream } = tts.toStream(safeText, {
        rate: rate || "+0%",
        pitch: pitch || "+0Hz",
      });

      const wordTimings = [];
      if (metadataStream) {
        metadataStream.on("data", (raw) => {
          try {
            const parsed = JSON.parse(raw.toString());
            const list = parsed.Metadata || [];
            for (const entry of list) {
              if (entry.Type === "WordBoundary" && entry.Data && entry.Data.text) {
                const startSec = (entry.Data.Offset || 0) / 10000000;
                const durSec = (entry.Data.Duration || 0) / 10000000;
                const wordText = (entry.Data.text.Text || "").trim();
                if (wordText) {
                  wordTimings.push({
                    text: wordText,
                    startSec,
                    endSec: startSec + durSec,
                  });
                }
              }
            }
          } catch (_) {}
        });
      }

      const chunks = [];
      for await (const chunk of audioStream) {
        chunks.push(chunk);
      }
      const buf = Buffer.concat(chunks);
      if (buf.length < 100) throw new Error("빈 오디오 응답");
      return { buffer: buf, wordTimings };
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 400 * attempt));
    } finally {
      try {
        tts.close();
      } catch (_) {}
    }
  }
  throw new Error(`AI 성우 생성 실패: ${lastErr ? lastErr.message : "네트워크 오류"}`);
}

async function synthesizePreview(text, voice, rate, pitch) {
  const { buffer } = await synthesizeWithTimings(text, voice, rate, pitch);
  return buffer;
}

/**
 * 대본을 장면 블록(--- 구분선) 및 문장 단위로 분리
 */
function parseScriptToScenes(script) {
  const normalized = script.replace(/\r\n/g, "\n").trim();
  const hasExplicitDividers = /^\s*---+\s*$/m.test(normalized);
  const rawBlocks = hasExplicitDividers
    ? normalized
        .split(/^\s*---+\s*$/m)
        .map((b) => b.trim())
        .filter(Boolean)
    : [normalized];

  const scenes = rawBlocks.map((blockText, sceneIdx) => {
    const paragraphs = blockText
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean);

    const sentences = [];
    for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
      const lines = paragraphs[pIdx]
        .split(/\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      const paraSentences = [];
      for (const line of lines) {
        // [01] 같은 장면 번호 라벨 줄은 건너뛰기
        if (/^\[?\d{1,2}\]?\s*$/.test(line)) continue;
        const parts = line.match(/[^.!?…]+[.!?…]*["'”’)\]]*/g) || [line];
        for (const part of parts) {
          const cleaned = part.trim();
          if (!cleaned) continue;
          if (cleaned.length > 95) {
            paraSentences.push(...splitLongText(cleaned, 78));
          } else {
            paraSentences.push(cleaned);
          }
        }
      }

      paraSentences.forEach((text, sIdx) => {
        sentences.push({
          text,
          sceneIdx,
          isParagraphEnd: sIdx === paraSentences.length - 1 && pIdx < paragraphs.length - 1,
          isSceneEnd: false,
        });
      });
    }

    if (sentences.length > 0 && sceneIdx < rawBlocks.length - 1) {
      sentences[sentences.length - 1].isSceneEnd = true;
    }

    return { sceneIdx, sentences };
  });

  return { hasExplicitDividers, scenes };
}

function splitLongText(text, maxLen) {
  const res = [];
  let remaining = text.trim();
  while (remaining.length > maxLen) {
    let cut = remaining.lastIndexOf(",", maxLen);
    if (cut < maxLen * 0.4) cut = remaining.lastIndexOf(" ", maxLen);
    if (cut < maxLen * 0.3) cut = maxLen;
    else cut += 1;
    res.push(remaining.slice(0, cut).trim());
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) res.push(remaining);
  return res;
}

/**
 * 단어별 실제 밀리초 타임스탬프(WordBoundary)를 이용해 음성과 100% 칼박자 자막 생성
 */
function buildExactWordSyncedCues(wordTimings, baseOffsetSec, segDur, isVertical) {
  const maxChars = isVertical ? 12 : 18;
  const cues = [];
  let bucket = [];
  let bucketChars = 0;

  const flush = (nextWordStartSec) => {
    if (bucket.length === 0) return;
    const text = bucket.map((w) => w.text).join(" ").trim();
    const start = baseOffsetSec + bucket[0].startSec;
    let end = baseOffsetSec + bucket[bucket.length - 1].endSec + 0.07;
    if (nextWordStartSec !== null) {
      end = Math.min(end, baseOffsetSec + nextWordStartSec - 0.01);
    } else {
      end = Math.min(end, baseOffsetSec + segDur);
    }
    if (end <= start) end = start + 0.15;
    cues.push({ start, end, text });
    bucket = [];
    bucketChars = 0;
  };

  for (let i = 0; i < wordTimings.length; i++) {
    const w = wordTimings[i];
    const prev = bucket.length > 0 ? bucket[bucket.length - 1] : null;
    const gap = prev ? w.startSec - prev.endSec : 0;
    const remainingCount = wordTimings.length - i;

    // 마지막 단어 1개만 외롭게 떨어지는 것 방지 (조금 넘더라도 4자 이내면 같이 묶음)
    const isLastTinyWord = remainingCount === 1 && w.text.length <= 4 && bucketChars + 1 + w.text.length <= maxChars + 4;
    const wouldOverflow = !isLastTinyWord && bucket.length > 0 && bucketChars + 1 + w.text.length > maxChars;
    const naturalPause = bucket.length > 0 && gap > 0.22 && bucketChars >= 6;
    const prevEndedPunct = prev && /[,，.!?…]$/.test(prev.text) && bucketChars >= 6;

    if (wouldOverflow || naturalPause || prevEndedPunct) {
      flush(w.startSec);
    }

    bucket.push(w);
    bucketChars += (bucket.length > 1 ? 1 : 0) + w.text.length;
  }
  flush(null);

  return cues;
}

/**
 * WordBoundary가 없는 음성(직접 녹음 또는 일부 다국어 음성)용 폴백 자막 생성
 */
function buildFallbackCues(text, startSec, endSec, isVertical) {
  const maxChars = isVertical ? 13 : 21;
  const chunks = text.length > maxChars ? splitLongText(text, maxChars) : [text];
  const totalChars = chunks.reduce((acc, c) => acc + c.length, 0) || 1;
  // 앞뒤 패딩 미세 보정 (TTS 무음 여백 고려)
  const effectiveStart = startSec + Math.min(0.08, (endSec - startSec) * 0.05);
  const effectiveEnd = endSec - Math.min(0.15, (endSec - startSec) * 0.08);
  const duration = Math.max(0.2, effectiveEnd - effectiveStart);

  const cues = [];
  let cursor = effectiveStart;
  for (const chunk of chunks) {
    const share = (chunk.length / totalChars) * duration;
    cues.push({
      start: cursor,
      end: Math.min(endSec, cursor + share),
      text: chunk.trim(),
    });
    cursor += share;
  }
  return cues;
}

function generateAssFile(assPath, cues, width, height, styleName, fontSizeInput, marginVInput) {
  const isVertical = height > width;
  const scaleFactor = (isVertical ? width : height) / 1080;
  const rawFont = Number(fontSizeInput) || 90;
  const rawMargin = Number(marginVInput) || (isVertical ? 260 : 150);
  const fontSize = Math.max(24, Math.round(rawFont * scaleFactor));
  const marginV = Math.max(10, Math.round(rawMargin * scaleFactor));
  const marginLR = Math.round((isVertical ? 60 : 90) * scaleFactor);

  let primaryColour = "&H00FFFFFF";
  let outlineColour = "&H00000000";
  let backColour = "&H96000000";
  let borderStyle = 1;
  let outline = 3;
  let shadow = 2;

  if (styleName === "box") {
    primaryColour = "&H00FFFFFF";
    outlineColour = "&H8A000000";
    backColour = "&H8A000000";
    borderStyle = 3;
    outline = 13;
    shadow = 0;
  } else if (styleName === "yellow") {
    primaryColour = "&H0048E6FF";
    outlineColour = "&H00000000";
    backColour = "&H80000000";
    borderStyle = 1;
    outline = 3.5;
    shadow = 2;
  }

  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Malgun Gothic,${fontSize},${primaryColour},&H000000FF,${outlineColour},${backColour},-1,0,0,0,100,100,0,0,${borderStyle},${outline},${shadow},2,${marginLR},${marginLR},${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const lines = cues.map(
    (c) =>
      `Dialogue: 0,${formatAssTime(c.start)},${formatAssTime(c.end)},Default,,0,0,0,,${escapeAssText(c.text)}`
  );

  fs.writeFileSync(assPath, "\uFEFF" + header + lines.join("\n") + "\n", "utf8");
}

async function createDemoImages(workDir, width, height) {
  const themes = [
    { bg1: "#111927", bg2: "#2c3e55", accent: "#cbd5e1", orbX: 0.72, orbY: 0.28, orbColor: "#e2e8f0", hill1: "#1b2636", hill2: "#0f1724", particles: true },
    { bg1: "#1f0f0f", bg2: "#5c2018", accent: "#f97316", orbX: 0.5, orbY: 0.35, orbColor: "#fb923c", hill1: "#2a1210", hill2: "#140807", particles: false },
    { bg1: "#0f141e", bg2: "#292218", accent: "#f59e0b", orbX: 0.3, orbY: 0.42, orbColor: "#fbbf24", hill1: "#1d1812", hill2: "#0d0b08", particles: false },
    { bg1: "#121820", bg2: "#334155", accent: "#94a3b8", orbX: 0.65, orbY: 0.25, orbColor: "#f8fafc", hill1: "#1e293b", hill2: "#0f172a", particles: true },
  ];

  const outPaths = [];
  for (let i = 0; i < themes.length; i++) {
    const t = themes[i];
    const ox = Math.round(width * t.orbX);
    const oy = Math.round(height * t.orbY);
    const r = Math.round(Math.min(width, height) * 0.14);

    let dots = "";
    if (t.particles) {
      for (let k = 0; k < 55; k++) {
        const px = Math.round((((k * 173 + i * 97) % 1000) / 1000) * width);
        const py = Math.round((((k * 311 + i * 53) % 1000) / 1000) * height * 0.85);
        const pr = (k % 3) + 1.5;
        const op = (0.25 + (k % 5) * 0.12).toFixed(2);
        dots += `<circle cx="${px}" cy="${py}" r="${pr}" fill="#ffffff" opacity="${op}" />`;
      }
    }

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
      <defs>
        <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="${t.bg1}" />
          <stop offset="100%" stop-color="${t.bg2}" />
        </linearGradient>
        <radialGradient id="glow" cx="50%" cy="50%" r="50%">
          <stop offset="0%" stop-color="${t.orbColor}" stop-opacity="0.75" />
          <stop offset="55%" stop-color="${t.accent}" stop-opacity="0.22" />
          <stop offset="100%" stop-color="${t.bg2}" stop-opacity="0" />
        </radialGradient>
        <radialGradient id="vignette" cx="50%" cy="50%" r="70%">
          <stop offset="55%" stop-color="#000000" stop-opacity="0" />
          <stop offset="100%" stop-color="#000000" stop-opacity="0.55" />
        </radialGradient>
      </defs>
      <rect width="${width}" height="${height}" fill="url(#sky)" />
      <circle cx="${ox}" cy="${oy}" r="${r * 2.5}" fill="url(#glow)" />
      <circle cx="${ox}" cy="${oy}" r="${Math.round(r * 0.52)}" fill="${t.orbColor}" opacity="0.88" />
      <path d="M0 ${Math.round(height * 0.72)} Q ${Math.round(width * 0.25)} ${Math.round(height * 0.56)}, ${Math.round(width * 0.52)} ${Math.round(height * 0.68)} T ${width} ${Math.round(height * 0.62)} L ${width} ${height} L 0 ${height} Z" fill="${t.hill1}" />
      <path d="M0 ${Math.round(height * 0.82)} Q ${Math.round(width * 0.35)} ${Math.round(height * 0.70)}, ${Math.round(width * 0.72)} ${Math.round(height * 0.80)} T ${width} ${Math.round(height * 0.75)} L ${width} ${height} L 0 ${height} Z" fill="${t.hill2}" />
      ${dots}
      <rect width="${width}" height="${height}" fill="url(#vignette)" />
    </svg>`;

    const imgPath = path.join(workDir, `demo_${i}.jpg`);
    await sharp(Buffer.from(svg)).jpeg({ quality: 92 }).toFile(imgPath);
    outPaths.push(imgPath);
  }
  return outPaths;
}

/**
 * 한 장의 정지 이미지를 4x 서브픽셀 업스케일 기반의 흔들림 없는 시네마틱 모션 클립으로 렌더링
 */
async function renderImageShot({ imgName, clipName, dur, width, height, fps, motion, modeIdx, workDir }) {
  const frames = Math.max(24, Math.round(dur * fps));
  const fadeDur = Math.min(0.45, dur / 4);
  const fadeOutStart = Math.max(0, dur - fadeDur);

  if (motion === "kenburns") {
    // 최대 8K(7680px)까지 서브픽셀 업스케일 후 zoompan 적용 -> 떨림 0% + 메모리 안전
    const upScale = width >= 2560 ? 3 : 4;
    const upW = width * upScale;
    const upH = height * upScale;
    const mode = modeIdx % 4;
    const zoomRange = 0.09; // 자연스럽고 우아한 9% 줌
    const step = (zoomRange / frames).toFixed(7);
    let zExpr, xExpr, yExpr;

    if (mode === 0) {
      // 순수 중앙 천천히 줌인 (떨림 0%)
      zExpr = `1+${step}*on`;
      xExpr = `iw/2-(iw/zoom/2)`;
      yExpr = `ih/2-(ih/zoom/2)`;
    } else if (mode === 1) {
      // 순수 중앙 천천히 줌아웃 (떨림 0%)
      zExpr = `${(1 + zoomRange).toFixed(3)}-${step}*on`;
      xExpr = `iw/2-(iw/zoom/2)`;
      yExpr = `ih/2-(ih/zoom/2)`;
    } else if (mode === 2) {
      // 줌 고정(1.08) + 순수 왼쪽→오른쪽 느린 패닝 (줌/패닝 충돌 떨림 0%)
      zExpr = `1.08`;
      xExpr = `(iw-iw/zoom)*(0.15+0.70*on/${frames})`;
      yExpr = `ih/2-(ih/zoom/2)`;
    } else {
      // 줌 고정(1.08) + 순수 오른쪽→왼쪽 느린 패닝 (줌/패닝 충돌 떨림 0%)
      zExpr = `1.08`;
      xExpr = `(iw-iw/zoom)*(0.85-0.70*on/${frames})`;
      yExpr = `ih/2-(ih/zoom/2)`;
    }

    const vf = `scale=${upW}:${upH}:flags=bicubic,zoompan=z='${zExpr}':x='${xExpr}':y='${yExpr}':d=${frames}:s=${width}x${height}:fps=${fps},vignette=PI/6,fade=t=in:st=0:d=${fadeDur.toFixed(2)},fade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fadeDur.toFixed(2)}`;
    await runFfmpeg(
      [
        "-y",
        "-i",
        imgName,
        "-vf",
        vf,
        "-t",
        dur.toFixed(3),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "15",
        "-pix_fmt",
        "yuv420p",
        "-r",
        String(fps),
        clipName,
      ],
      workDir
    );
  } else {
    const vf = `scale=${width}:${height}:flags=lanczos,vignette=PI/6,fade=t=in:st=0:d=${fadeDur.toFixed(2)},fade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fadeDur.toFixed(2)}`;
    await runFfmpeg(
      [
        "-y",
        "-loop",
        "1",
        "-i",
        imgName,
        "-vf",
        vf,
        "-t",
        dur.toFixed(3),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "15",
        "-pix_fmt",
        "yuv420p",
        "-r",
        String(fps),
        clipName,
      ],
      workDir
    );
  }
}

/**
 * 짧은 동영상(MP4 등)을 반복 없이 딱 1번만 시네마틱 재생 후,
 * 남은 시간은 마지막 프레임에서 끊김 없이 자연스럽게 줌인으로 이어받기
 */
async function renderVideoShot({ srcPath, clipName, dur, width, height, fps, motion, workDir }) {
  const fadeDur = Math.min(0.45, dur / 4);
  const srcDur = await getAudioDuration(srcPath).catch(() => 5.0);

  // 영상 길이가 대사보다 길거나 비슷하면 1회만 깔끔하게 재생
  const maxSlowFactor = 1.38;
  if (dur <= srcDur * maxSlowFactor + 0.8) {
    const slowFactor = dur > srcDur ? Math.min(maxSlowFactor, dur / srcDur) : 1.0;
    const ptsFilter = slowFactor > 1.02 ? `setpts=${slowFactor.toFixed(4)}*PTS,` : "";
    const fadeOutStart = Math.max(0, dur - fadeDur);
    const vf = `${ptsFilter}scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height},unsharp=5:5:0.45:5:5:0.0,fps=${fps},vignette=PI/6,fade=t=in:st=0:d=${fadeDur.toFixed(2)},fade=t=out:st=${fadeOutStart.toFixed(2)}:d=${fadeDur.toFixed(2)}`;
    await runFfmpeg(
      [
        "-y",
        "-i",
        srcPath,
        "-an",
        "-vf",
        vf,
        "-t",
        dur.toFixed(3),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "15",
        "-pix_fmt",
        "yuv420p",
        "-r",
        String(fps),
        clipName,
      ],
      workDir
    );
    return;
  }

  // 대사가 영상보다 훨씬 길면:
  // Part A: 원본 영상을 우아한 1.35배 슬로우로 딱 1번 재생 (시작 페이드인만, 끝 페이드아웃 없음)
  // Part B: Part A의 마지막 프레임에서 zoom=1.0으로 끊김 없이 이어받아 천천히 줌인 + 끝 페이드아웃
  const slowFactor = 1.35;
  const playDur = Math.min(dur - 1.0, srcDur * slowFactor);
  const remainDur = Math.max(0.8, dur - playDur);

  const baseName = path.basename(clipName, ".mp4");
  const partA = `${baseName}_a.mp4`;
  const partB = `${baseName}_b.mp4`;
  const lastFrameRaw = path.join(workDir, `${baseName}_last_raw.jpg`);
  const lastFrameUp = path.join(workDir, `${baseName}_last_up.jpg`);
  const listFile = path.join(workDir, `${baseName}_concat.txt`);

  const vfA = `setpts=${slowFactor.toFixed(4)}*PTS,scale=${width}:${height}:force_original_aspect_ratio=increase:flags=lanczos,crop=${width}:${height},unsharp=5:5:0.45:5:5:0.0,fps=${fps},vignette=PI/6,fade=t=in:st=0:d=${fadeDur.toFixed(2)}`;
  await runFfmpeg(
    [
      "-y",
      "-i",
      srcPath,
      "-an",
      "-vf",
      vfA,
      "-t",
      playDur.toFixed(3),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "15",
      "-pix_fmt",
      "yuv420p",
      "-r",
      String(fps),
      partA,
    ],
    workDir
  );

  // Part A의 정확한 마지막 프레임 추출
  await runFfmpeg(
    ["-y", "-sseof", "-0.12", "-i", partA, "-frames:v", "1", "-q:v", "1", path.basename(lastFrameRaw)],
    workDir
  );

  const remainFrames = Math.max(24, Math.round(remainDur * fps));
  const fadeOutStartB = Math.max(0, remainDur - fadeDur);

  if (motion === "kenburns") {
    const upScale4 = width >= 2560 ? 3 : 4;
    const upW4 = width * upScale4;
    const upH4 = height * upScale4;
    const zoomRange = 0.08;
    const step = (zoomRange / remainFrames).toFixed(7);
    const vfB = `scale=${upW4}:${upH4}:flags=bicubic,zoompan=z='1+${step}*on':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${remainFrames}:s=${width}x${height}:fps=${fps},fade=t=out:st=${fadeOutStartB.toFixed(2)}:d=${fadeDur.toFixed(2)}`;
    await runFfmpeg(
      [
        "-y",
        "-i",
        path.basename(lastFrameRaw),
        "-vf",
        vfB,
        "-t",
        remainDur.toFixed(3),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "15",
        "-pix_fmt",
        "yuv420p",
        "-r",
        String(fps),
        partB,
      ],
      workDir
    );
  } else {
    const vfB = `scale=${width}:${height}:flags=lanczos,fade=t=out:st=${fadeOutStartB.toFixed(2)}:d=${fadeDur.toFixed(2)}`;
    await runFfmpeg(
      [
        "-y",
        "-loop",
        "1",
        "-i",
        path.basename(lastFrameRaw),
        "-vf",
        vfB,
        "-t",
        remainDur.toFixed(3),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "15",
        "-pix_fmt",
        "yuv420p",
        "-r",
        String(fps),
        partB,
      ],
      workDir
    );
  }

  fs.writeFileSync(listFile, `file '${partA}'\nfile '${partB}'\n`, "utf8");
  await runFfmpeg(
    ["-y", "-f", "concat", "-safe", "0", "-i", path.basename(listFile), "-c", "copy", clipName],
    workDir
  );
}

/**
 * 메인 롱폼 영상 자동 제작 파이프라인
 */
async function generateLongformVideo(opts) {
  const {
    title,
    script,
    voiceMode,
    voice,
    rate,
    pitch,
    aspect,
    quality,
    motion,
    subtitleEnabled,
    subtitleStyle,
    subtitleFontSize,
    subtitleMarginV,
    bgmVolume,
    useDemoImages,
    imageFiles,
    bgmFile,
    customAudioFile,
    onProgress,
  } = opts;

  const workDir = path.resolve(opts.workDir);
  const outputsDir = path.resolve(opts.outputsDir);
  const isVertical = aspect === "9:16";
  let width, height;
  if (quality === "1440p") {
    width = isVertical ? 1440 : 2560;
    height = isVertical ? 2560 : 1440;
  } else if (quality === "720p") {
    width = isVertical ? 720 : 1280;
    height = isVertical ? 1280 : 720;
  } else {
    width = isVertical ? 1080 : 1920;
    height = isVertical ? 1920 : 1080;
  }
  const fps = 24;

  // 1단계: 오디오 & 칼박자 자막 & 장면 구간 타임라인 생성
  const narrationWav = path.join(workDir, "narration.wav");
  let subtitleCues = [];
  let totalDuration = 0;
  let sceneDurations = []; // 대본 --- 구분선 기반 각 장면의 정확한 길이(초)

  if (voiceMode === "custom" && customAudioFile) {
    onProgress("1/4 내 목소리 파일 분석 중", 10, "녹음 파일을 표준 오디오로 변환하고 있습니다...");
    await runFfmpeg(
      ["-y", "-i", customAudioFile, "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", narrationWav],
      workDir
    );
    totalDuration = await getAudioDuration(narrationWav);

    if (script) {
      const { hasExplicitDividers, scenes } = parseScriptToScenes(script);
      const allSentences = scenes.flatMap((s) => s.sentences);
      const totalChars = allSentences.reduce((a, s) => a + s.text.length, 0) || 1;
      let cursor = 0;
      const sceneDurMap = new Array(scenes.length).fill(0);
      for (const s of allSentences) {
        const dur = (s.text.length / totalChars) * totalDuration;
        if (subtitleEnabled) {
          subtitleCues.push(...buildFallbackCues(s.text, cursor, cursor + dur, isVertical));
        }
        sceneDurMap[s.sceneIdx] += dur;
        cursor += dur;
      }
      if (hasExplicitDividers && scenes.length > 1) {
        sceneDurations = sceneDurMap;
      }
    }
    onProgress("1/4 음성 준비 완료", 35, `총 길이 약 ${Math.round(totalDuration)}초`);
  } else {
    const { hasExplicitDividers, scenes } = parseScriptToScenes(script);
    const allSentences = scenes.flatMap((s) => s.sentences);
    if (allSentences.length === 0) {
      throw new Error("읽을 수 있는 대본 문장이 없습니다.");
    }

    onProgress(
      "1/4 무료 AI 성우 목소리 + 칼박자 자막 생성 중",
      5,
      `총 ${allSentences.length}개 문장을 음성으로 변환하고 있습니다...`
    );

    const silShort = path.join(workDir, "sil_short.wav");
    const silLong = path.join(workDir, "sil_long.wav");
    await runFfmpeg(
      ["-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "0.22", "-c:a", "pcm_s16le", silShort],
      workDir
    );
    await runFfmpeg(
      ["-y", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "0.58", "-c:a", "pcm_s16le", silLong],
      workDir
    );
    const silShortDur = await getAudioDuration(silShort);
    const silLongDur = await getAudioDuration(silLong);

    const concatEntries = [];
    const sceneDurMap = new Array(scenes.length).fill(0);
    let currentTime = 0;

    for (let i = 0; i < allSentences.length; i++) {
      const item = allSentences[i];
      const pct = 5 + (i / allSentences.length) * 32;
      onProgress(
        "1/4 무료 AI 성우 목소리 + 칼박자 자막 생성 중",
        pct,
        `문장 ${i + 1} / ${allSentences.length} 정밀 싱크 처리 중...`
      );

      const { buffer: mp3Buf, wordTimings } = await synthesizeWithTimings(
        item.text,
        voice,
        rate,
        pitch
      );
      const segMp3 = path.join(workDir, `seg_${String(i).padStart(4, "0")}.mp3`);
      const segWav = path.join(workDir, `seg_${String(i).padStart(4, "0")}.wav`);
      fs.writeFileSync(segMp3, mp3Buf);

      await runFfmpeg(
        ["-y", "-i", segMp3, "-ar", "44100", "-ac", "2", "-c:a", "pcm_s16le", segWav],
        workDir
      );
      const segDur = await getAudioDuration(segWav);

      if (subtitleEnabled) {
        if (wordTimings && wordTimings.length > 0) {
          subtitleCues.push(
            ...buildExactWordSyncedCues(wordTimings, currentTime, segDur, isVertical)
          );
        } else {
          subtitleCues.push(
            ...buildFallbackCues(item.text, currentTime, currentTime + segDur, isVertical)
          );
        }
      }

      concatEntries.push(`file '${path.basename(segWav)}'`);
      currentTime += segDur;
      sceneDurMap[item.sceneIdx] += segDur;

      if (i < allSentences.length - 1) {
        if (item.isSceneEnd || item.isParagraphEnd) {
          concatEntries.push(`file '${path.basename(silLong)}'`);
          currentTime += silLongDur;
          sceneDurMap[item.sceneIdx] += silLongDur;
        } else {
          concatEntries.push(`file '${path.basename(silShort)}'`);
          currentTime += silShortDur;
          sceneDurMap[item.sceneIdx] += silShortDur;
        }
      }
    }

    concatEntries.push(`file '${path.basename(silLong)}'`);
    currentTime += silLongDur;
    if (sceneDurMap.length > 0) sceneDurMap[sceneDurMap.length - 1] += silLongDur;

    const audioListPath = path.join(workDir, "audio_list.txt");
    fs.writeFileSync(audioListPath, concatEntries.join("\n") + "\n", "utf8");

    await runFfmpeg(
      ["-y", "-f", "concat", "-safe", "0", "-i", "audio_list.txt", "-c", "copy", "narration.wav"],
      workDir
    );
    totalDuration = await getAudioDuration(narrationWav);

    if (hasExplicitDividers && scenes.length > 1) {
      // 합계 보정
      const sum = sceneDurMap.reduce((a, b) => a + b, 0) || 1;
      sceneDurations = sceneDurMap.map((d) => (d / sum) * totalDuration);
    }
  }

  // 2단계: 장면 미디어(그림 + 동영상) 전처리 및 대본 구간 매칭
  onProgress("2/4 장면 그림/영상 준비 중", 40, "모든 장면을 영상 규격에 맞게 다듬고 있습니다...");

  const rawMedia = useDemoImages ? await createDemoImages(workDir, width, height) : imageFiles;

  const prepWidth = motion === "kenburns" ? Math.round(width * 1.3) : width;
  const prepHeight = motion === "kenburns" ? Math.round(height * 1.3) : height;
  const safeW = prepWidth % 2 === 0 ? prepWidth : prepWidth + 1;
  const safeH = prepHeight % 2 === 0 ? prepHeight : prepHeight + 1;

  const preparedMedia = [];
  for (let i = 0; i < rawMedia.length; i++) {
    const src = rawMedia[i];
    if (isVideoFile(src)) {
      preparedMedia.push({ type: "video", path: src });
    } else {
      const outImg = path.join(workDir, `img_${String(i).padStart(4, "0")}.jpg`);
      await sharp(src)
        .rotate()
        .resize(safeW, safeH, { fit: "cover", position: "attention", kernel: "lanczos3" })
        .jpeg({ quality: 98, chromaSubsampling: "4:4:4" })
        .toFile(outImg);
      preparedMedia.push({ type: "image", path: outImg });
    }
  }

  // 각 미디어별 정확한 재생 시간 계산
  // 대본에 --- 구분선이 있으면 각 장면(---) 길이에 맞춰 1:1 매칭!
  const mediaCount = preparedMedia.length;
  let mediaDurations = [];

  if (sceneDurations.length > 0 && sceneDurations.length === mediaCount) {
    mediaDurations = sceneDurations;
  } else if (sceneDurations.length > 0 && mediaCount > sceneDurations.length) {
    // 미디어가 장면 수보다 많으면 각 장면 안에 균등 분배
    const perScene = mediaCount / sceneDurations.length;
    for (let m = 0; m < mediaCount; m++) {
      const sIdx = Math.min(sceneDurations.length - 1, Math.floor(m / perScene));
      const countInThisScene = Array.from({ length: mediaCount }).filter(
        (_, k) => Math.min(sceneDurations.length - 1, Math.floor(k / perScene)) === sIdx
      ).length;
      mediaDurations.push(sceneDurations[sIdx] / Math.max(1, countInThisScene));
    }
  } else {
    mediaDurations = new Array(mediaCount).fill(totalDuration / mediaCount);
  }

  // 3단계: 장면 렌더링 (누적 오차 보정으로 28장면 이상에서도 끝까지 0.01초 칼싱크 유지!)
  const sceneClips = [];
  let clipCounter = 0;
  let targetCumDur = 0;
  let actualCumDur = 0;

  for (let i = 0; i < mediaCount; i++) {
    const media = preparedMedia[i];
    targetCumDur += mediaDurations[i];
    const dur = Math.max(1.0, targetCumDur - actualCumDur);
    const pct = 44 + (i / mediaCount) * 38;
    onProgress(
      "3/4 장면 영상 렌더링 중",
      pct,
      `장면 ${i + 1} / ${mediaCount} 시네마틱 효과 적용 중... (${Math.round(dur)}초)`
    );

    if (media.type === "video") {
      const clipName = `clip_${String(clipCounter++).padStart(4, "0")}.mp4`;
      await renderVideoShot({
        srcPath: media.path,
        clipName,
        dur,
        width,
        height,
        fps,
        motion,
        workDir,
      });
      sceneClips.push(clipName);
      actualCumDur += await getAudioDuration(path.join(workDir, clipName)).catch(() => dur);
    } else if (motion === "kenburns" && dur > 20) {
      // 20초 이상 긴 장면은 서로 다른 2가지 카메라 움직임(줌인 -> 패닝)으로 분할해 훨씬 덜 지루하게!
      const half1 = dur / 2;
      const half2 = dur - half1;
      const clip1 = `clip_${String(clipCounter++).padStart(4, "0")}.mp4`;
      const clip2 = `clip_${String(clipCounter++).padStart(4, "0")}.mp4`;

      await renderImageShot({
        imgName: path.basename(media.path),
        clipName: clip1,
        dur: half1,
        width,
        height,
        fps,
        motion,
        modeIdx: i * 2,
        workDir,
      });
      await renderImageShot({
        imgName: path.basename(media.path),
        clipName: clip2,
        dur: half2,
        width,
        height,
        fps,
        motion,
        modeIdx: i * 2 + 2,
        workDir,
      });
      sceneClips.push(clip1, clip2);
      actualCumDur += await getAudioDuration(path.join(workDir, clip1)).catch(() => half1);
      actualCumDur += await getAudioDuration(path.join(workDir, clip2)).catch(() => half2);
    } else {
      const clipName = `clip_${String(clipCounter++).padStart(4, "0")}.mp4`;
      await renderImageShot({
        imgName: path.basename(media.path),
        clipName,
        dur,
        width,
        height,
        fps,
        motion,
        modeIdx: i,
        workDir,
      });
      sceneClips.push(clipName);
      actualCumDur += await getAudioDuration(path.join(workDir, clipName)).catch(() => dur);
    }
  }

  // 4단계: 최종 합치기 + 칼박자 자막 + BGM
  onProgress("4/4 최종 합치기 및 자막 입히기", 85, "오디오·배경음악·칼박자 자막을 합치고 있습니다...");

  const videoListPath = path.join(workDir, "video_list.txt");
  fs.writeFileSync(
    videoListPath,
    sceneClips.map((c) => `file '${c}'`).join("\n") + "\n",
    "utf8"
  );

  await runFfmpeg(
    ["-y", "-f", "concat", "-safe", "0", "-i", "video_list.txt", "-c", "copy", "video_raw.mp4"],
    workDir
  );

  const hasSubtitles = subtitleEnabled && subtitleCues.length > 0;
  if (hasSubtitles) {
    generateAssFile(
      path.join(workDir, "subtitles.ass"),
      subtitleCues,
      width,
      height,
      subtitleStyle,
      subtitleFontSize,
      subtitleMarginV
    );
  }

  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(
    now.getDate()
  ).padStart(2, "0")}_${String(now.getHours()).padStart(2, "0")}${String(
    now.getMinutes()
  ).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
  const safeTitle = sanitizeFilename(title) || "롱폼영상";
  const outputFilename = `${safeTitle}_${stamp}.mp4`;
  const outputPath = path.join(outputsDir, outputFilename);

  const finalArgs = ["-y", "-i", "video_raw.mp4", "-i", "narration.wav"];
  const useBgm = Boolean(bgmFile && bgmVolume > 0.005);
  if (useBgm) {
    finalArgs.push("-stream_loop", "-1", "-i", bgmFile);
  }

  const filterComplexParts = [];
  if (hasSubtitles) {
    filterComplexParts.push(`[0:v]ass=subtitles.ass[vout]`);
  }
  if (useBgm) {
    const fadeStart = Math.max(0, totalDuration - 2.5).toFixed(2);
    filterComplexParts.push(
      `[2:a]volume=${bgmVolume.toFixed(3)},afade=t=out:st=${fadeStart}:d=2.5[bgm];[1:a][bgm]amix=inputs=2:duration=first:dropout_transition=2,volume=2.0,alimiter=limit=0.95[aout]`
    );
  }

  if (filterComplexParts.length > 0) {
    finalArgs.push("-filter_complex", filterComplexParts.join(";"));
  }

  finalArgs.push("-map", hasSubtitles ? "[vout]" : "0:v");
  finalArgs.push("-map", useBgm ? "[aout]" : "1:a");

  if (hasSubtitles) {
    finalArgs.push(
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-pix_fmt", "yuv420p",
      "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709"
    );
  } else {
    finalArgs.push("-c:v", "copy");
  }

  finalArgs.push(
    "-c:a",
    "aac",
    "-b:a",
    "192k",
    "-shortest",
    "-movflags",
    "+faststart",
    outputPath
  );

  onProgress("4/4 최종 MP4 저장 중", 86, "자막과 배경음악을 합치며 최종 인코딩을 시작합니다...");
  await runFfmpeg(finalArgs, workDir, (encodedSec) => {
    const ratio = Math.min(0.99, Math.max(0, encodedSec / (totalDuration || 1)));
    const pct = 86 + ratio * 13; // 86% ~ 99% 실시간 증가!
    const curM = Math.floor(encodedSec / 60);
    const curS = Math.floor(encodedSec % 60);
    const totM = Math.floor(totalDuration / 60);
    const totS = Math.floor(totalDuration % 60);
    onProgress(
      "4/4 최종 MP4 인코딩 중 (정상 진행 중)",
      pct,
      `영상 처리 중: ${curM}분 ${String(curS).padStart(2, "0")}초 / ${totM}분 ${String(totS).padStart(2, "0")}초`
    );
  });

  return {
    filename: outputFilename,
    outputPath,
    durationSec: totalDuration,
  };
}

module.exports = {
  KOREAN_VOICES,
  synthesizePreview,
  generateLongformVideo,
};
