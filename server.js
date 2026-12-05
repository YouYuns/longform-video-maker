const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { exec } = require("child_process");
const {
  KOREAN_VOICES,
  synthesizePreview,
  generateLongformVideo,
} = require("./videoEngine");

const app = express();
const PORT = 8765;

const ROOT_DIR = __dirname;
const UPLOADS_DIR = path.join(ROOT_DIR, "uploads");
const OUTPUTS_DIR = path.join(ROOT_DIR, "outputs");
const WORK_DIR = path.join(ROOT_DIR, "work");

for (const dir of [UPLOADS_DIR, OUTPUTS_DIR, WORK_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

app.use(express.json({ limit: "20mb" }));
app.use(express.static(path.join(ROOT_DIR, "public")));
app.use("/outputs", express.static(OUTPUTS_DIR));

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!req.uploadBatchDir) {
      const batchId = crypto.randomBytes(6).toString("hex");
      req.uploadBatchDir = path.join(UPLOADS_DIR, batchId);
      fs.mkdirSync(req.uploadBatchDir, { recursive: true });
    }
    cb(null, req.uploadBatchDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || ".bin";
    const safeIdx = String(Date.now()) + "_" + crypto.randomBytes(3).toString("hex");
    cb(null, safeIdx + ext.toLowerCase());
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 300 * 1024 * 1024, // 300MB per file
    files: 200,
    fieldSize: 20 * 1024 * 1024, // 20MB script text
  },
});

const jobs = new Map();

app.get("/api/voices", (req, res) => {
  res.json({ voices: KOREAN_VOICES });
});

app.post("/api/preview-voice", async (req, res) => {
  try {
    const { voice, rate, pitch } = req.body || {};
    const sampleText =
      "안녕하세요. 무료 AI 롱폼 영상 제작기 목소리 미리듣기입니다. 차분하고 또렷하게 이야기를 들려드립니다.";
    const mp3Buffer = await synthesizePreview(
      sampleText,
      voice || "ko-KR-InJoonNeural",
      rate || "-3%",
      pitch || "-2Hz"
    );
    res.setHeader("Content-Type", "audio/mpeg");
    res.send(mp3Buffer);
  } catch (err) {
    console.error("Preview error:", err);
    res.status(500).json({ error: err.message || "미리듣기 생성 실패" });
  }
});

app.post(
  "/api/generate",
  upload.fields([
    { name: "images", maxCount: 150 },
    { name: "bgm", maxCount: 1 },
    { name: "customAudio", maxCount: 1 },
  ]),
  (req, res) => {
    try {
      const body = req.body || {};
      const files = req.files || {};
      const imageFiles = (files.images || []).map((f) => f.path);
      const bgmFile = files.bgm && files.bgm[0] ? files.bgm[0].path : null;
      const customAudioFile =
        files.customAudio && files.customAudio[0] ? files.customAudio[0].path : null;

      const script = (body.script || "").trim();
      const voiceMode = body.voiceMode || "tts";
      const useDemoImages = body.useDemoImages === "true";

      if (voiceMode === "tts" && !script) {
        return res.status(400).json({ error: "대본을 입력해 주세요." });
      }
      if (voiceMode === "custom" && !customAudioFile) {
        return res.status(400).json({ error: "직접 녹음한 음성 파일을 올려주세요." });
      }
      if (!useDemoImages && imageFiles.length === 0) {
        return res.status(400).json({ error: "장면 그림을 1장 이상 넣어주세요." });
      }

      const jobId = crypto.randomBytes(8).toString("hex");
      const job = {
        id: jobId,
        status: "running",
        stage: "작업 준비 중",
        percent: 2,
        message: "초기화하고 있습니다...",
        outputUrl: null,
        outputPath: null,
        filename: null,
        durationSec: 0,
        error: null,
      };
      jobs.set(jobId, job);

      const updateProgress = (stage, percent, message) => {
        job.stage = stage;
        job.percent = Math.min(100, Math.max(0, Math.round(percent)));
        if (message) job.message = message;
      };

      const jobWorkDir = path.join(WORK_DIR, jobId);
      fs.mkdirSync(jobWorkDir, { recursive: true });

      generateLongformVideo({
        title: body.title || "",
        script,
        voiceMode,
        voice: body.voice || "ko-KR-InJoonNeural",
        rate: body.rate || "-3%",
        pitch: body.pitch || "-2Hz",
        aspect: body.aspect || "16:9",
        quality: body.quality || "1080p",
        motion: body.motion || "kenburns",
        subtitleEnabled: body.subtitleEnabled !== "false",
        subtitleStyle: body.subtitleStyle || "box",
        subtitleFontSize: parseInt(body.subtitleFontSize || "90", 10),
        subtitleMarginV: parseInt(body.subtitleMarginV || "150", 10),
        bgmVolume: parseFloat(body.bgmVolume || "0.14"),
        useDemoImages,
        imageFiles,
        bgmFile,
        customAudioFile,
        workDir: jobWorkDir,
        outputsDir: OUTPUTS_DIR,
        onProgress: updateProgress,
      })
        .then((result) => {
          job.status = "done";
          job.stage = "완료!";
          job.percent = 100;
          job.message = "영상이 성공적으로 완성되었습니다.";
          job.filename = result.filename;
          job.outputPath = result.outputPath;
          job.outputUrl = "/outputs/" + encodeURIComponent(result.filename);
          job.durationSec = result.durationSec;
          // 임시 폴더 정리
          fs.rm(jobWorkDir, { recursive: true, force: true }, () => {});
          if (req.uploadBatchDir) {
            fs.rm(req.uploadBatchDir, { recursive: true, force: true }, () => {});
          }
        })
        .catch((err) => {
          console.error("Job failed:", err);
          job.status = "error";
          job.error = err.message || "영상 생성 중 오류가 발생했습니다.";
          fs.rm(jobWorkDir, { recursive: true, force: true }, () => {});
          if (req.uploadBatchDir) {
            fs.rm(req.uploadBatchDir, { recursive: true, force: true }, () => {});
          }
        });

      res.json({ jobId });
    } catch (err) {
      console.error("Generate endpoint error:", err);
      res.status(500).json({ error: err.message });
    }
  }
);

app.get("/api/jobs/:jobId", (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "작업을 찾을 수 없습니다." });
  res.json(job);
});

app.get("/api/outputs", (req, res) => {
  try {
    const entries = fs
      .readdirSync(OUTPUTS_DIR)
      .filter((f) => f.toLowerCase().endsWith(".mp4"))
      .map((name) => {
        const stat = fs.statSync(path.join(OUTPUTS_DIR, name));
        return {
          name,
          sizeMB: (stat.size / (1024 * 1024)).toFixed(1),
          mtime: stat.mtimeMs,
          createdAt: new Date(stat.mtimeMs).toLocaleString("ko-KR"),
        };
      })
      .sort((a, b) => b.mtime - a.mtime);
    res.json({ files: entries });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/open-folder", (req, res) => {
  exec(`explorer.exe "${OUTPUTS_DIR}"`);
  res.json({ ok: true, path: OUTPUTS_DIR });
});

app.listen(PORT, "127.0.0.1", () => {
  console.log("==============================================");
  console.log(`  무료 AI 롱폼 영상 제작기 실행됨!`);
  console.log(`  브라우저 주소: http://localhost:${PORT}`);
  console.log(`  영상 저장 위치: ${OUTPUTS_DIR}`);
  console.log("==============================================");
});
