import fs from "fs";
import path from "path";
import os from "os";
import { execFile } from "child_process";
import { promisify } from "util";
import { bundle } from "@remotion/bundler";
import { selectComposition, renderMedia } from "@remotion/renderer";
import { put } from "@vercel/blob";
import { synthesizeSceneAudio } from "./tts";
import { compileTimeline, type SpeechResult } from "./timing";
import type { Timeline } from "./remotion/contracts";

const execFileAsync = promisify(execFile);

function resolveChromeExecutable(): string | undefined {
  const candidates = [
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.REMOTION_CHROME_EXECUTABLE,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export interface RenderStatusPayload {
  status: string;
  progress: number;
  stage: string;
  videoUrl?: string;
  duration?: number;
  aspectRatio?: string;
  error?: string;
}

export interface RenderJobParams {
  projectId: string;
  storyboard: {
    title: string;
    scenes: Array<Record<string, any>>;
  };
  voiceId?: string;
  voiceName?: string;
  musicId?: string;
  aspectRatio?: "9:16" | "16:9" | "1:1";
  outputMp4Path: string;
  statusFilePath: string;
  apiKey?: string;
  onStatus?: (data: RenderStatusPayload) => void | Promise<void>;
}

export function updateRenderStatus(
  statusPath: string,
  data: RenderStatusPayload
) {
  try {
    fs.mkdirSync(path.dirname(statusPath), { recursive: true });
    fs.writeFileSync(
      statusPath,
      JSON.stringify(
        {
          status: data.status,
          progress: data.progress,
          stage: data.stage,
          videoUrl: data.videoUrl || "",
          duration: data.duration || 0,
          aspectRatio: data.aspectRatio || "9:16",
          error: data.error || "",
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      )
    );
  } catch (err) {
    console.warn("Error writing render status file:", err);
  }
}

export async function runRemotionRenderJob(params: RenderJobParams): Promise<string> {
  const {
    projectId,
    storyboard,
    voiceId = "Q1NHvGuV9SzxtiSnVDEH",
    voiceName = "viraj",
    musicId = "lofi",
    aspectRatio = "9:16",
    outputMp4Path,
    statusFilePath,
    apiKey = (process.env.ELEVENLABS_API_KEY || "").trim(),
    onStatus,
  } = params;

  const reportStatus = async (data: RenderStatusPayload) => {
    updateRenderStatus(statusFilePath, data);
    if (onStatus) {
      try {
        await onStatus(data);
      } catch (cbErr) {
        console.warn("onStatus callback error:", cbErr);
      }
    }
  };

  const projectDir = path.join(process.cwd(), "public", "renders", projectId);
  const audioDir = path.join(projectDir, "audio");
  const previewDir = path.join(projectDir, "previews");
  fs.mkdirSync(audioDir, { recursive: true });
  fs.mkdirSync(previewDir, { recursive: true });
  fs.mkdirSync(path.dirname(outputMp4Path), { recursive: true });

  try {
    await reportStatus({
      status: "rendering",
      progress: 5,
      stage: `Synthesizing neural voiceover (${voiceName})...`,
    });

    // 1. Synthesize Audio for each scene in parallel
    const speechMap: Record<string, SpeechResult> = {};
    const rawScenes = storyboard.scenes || [];

    await reportStatus({
      status: "rendering",
      progress: 10,
      stage: `Synthesizing neural voiceover in parallel (${voiceName})...`,
    });

    const speechResults = await Promise.all(
      rawScenes.map(async (scene, i) => {
        const sceneId = scene.id || scene.sceneId || `scene-${i + 1}`;
        const destAudio = path.join(audioDir, `${sceneId}.mp3`);
        const speech = await synthesizeSceneAudio({
          text: scene.narration,
          voiceId,
          voiceName,
          destPath: destAudio,
          apiKey,
        });
        speech.audioFile = `renders/${projectId}/audio/${sceneId}.mp3`;
        return { sceneId, speech };
      })
    );

    for (const { sceneId, speech } of speechResults) {
      speechMap[sceneId] = speech;
    }

    // 2. Compile Timeline with precise cue frames
    await reportStatus({
      status: "rendering",
      progress: 30,
      stage: "Compiling kinetic timeline and audio cues...",
    });

    const timeline: Timeline = compileTimeline(
      storyboard.title || "VidyaMotion Explainer",
      rawScenes,
      speechMap,
      aspectRatio
    );

    // Save timeline.json for debugging and inspector
    fs.writeFileSync(
      path.join(projectDir, "timeline.json"),
      JSON.stringify(timeline, null, 2)
    );

    // 3. Bundle Remotion Composition
    await reportStatus({
      status: "rendering",
      progress: 38,
      stage: "Bundling React motion graphics engine...",
    });

    const entryPoint = path.join(process.cwd(), "src", "lib", "video", "remotion", "Root.tsx");
    const serveUrl = await bundle({
      entryPoint,
      publicDir: path.join(process.cwd(), "public"),
      enableCaching: true,
    });

    const browserExecutable = resolveChromeExecutable();
    const inputProps = { timeline };

    const composition = await selectComposition({
      serveUrl,
      id: "Explainer",
      inputProps,
      browserExecutable,
    });

    // 4. Render Final MP4 Media with Multi-Core Concurrency & Hardware Acceleration
    const cpuCores = os.cpus()?.length || 4;
    // On 8GB Macs, 4 parallel workers prevents virtual memory swapping and maximizes throughput
    const renderConcurrency = Math.min(4, Math.max(2, Math.floor(cpuCores / 2)));

    const resolutionMap: Record<string, string> = {
      "9:16": "1080x1920 (Vertical)",
      "16:9": "1920x1080 (Landscape)",
      "1:1": "1080x1080 (Square)",
    };
    const resLabel = resolutionMap[aspectRatio] || "1080x1920";

    await reportStatus({
      status: "rendering",
      progress: 45,
      stage: `Rendering ${resLabel} 30fps MP4 (Turbo Mode on ${renderConcurrency} workers)...`,
      aspectRatio,
    });

    const tempPartialMp4 = path.join(projectDir, "output.partial.mp4");

    await renderMedia({
      serveUrl,
      composition,
      inputProps,
      browserExecutable,
      codec: "h264",
      audioCodec: "aac",
      pixelFormat: "yuv420p",
      imageFormat: "jpeg",
      jpegQuality: 88,
      x264Preset: "veryfast",
      hardwareAcceleration: os.platform() === "darwin" ? "if-possible" : "disable",
      chromiumOptions: {
        gl: os.platform() === "darwin" ? "angle" : "swiftshader",
      },
      outputLocation: tempPartialMp4,
      concurrency: renderConcurrency,
      videoBitrate: "4.5M",
      onProgress: ({ progress }) => {
        const renderProgress = Math.round(45 + progress * 50);
        void reportStatus({
          status: "rendering",
          progress: renderProgress,
          stage: `Rendering motion graphics frames (${Math.round(progress * 100)}%)...`,
        });
      },
    });

    // Move partial MP4 to final destination
    if (fs.existsSync(tempPartialMp4)) {
      fs.renameSync(tempPartialMp4, outputMp4Path);
    }

    // 5. Fast Scene Preview Stills Extraction via ffmpeg
    await reportStatus({
      status: "rendering",
      progress: 96,
      stage: "Extracting high-resolution scene thumbnails...",
    });

    await Promise.all(
      timeline.scenes.map(async (s) => {
        const targetFrame = s.start + Math.min(s.frames - 2, Math.max(10, s.cueFrame + 15));
        const timeSeconds = (targetFrame / 30).toFixed(2);
        const destPng = path.join(previewDir, `${s.id}.png`);
        try {
          await execFileAsync("ffmpeg", [
            "-y",
            "-ss",
            timeSeconds,
            "-i",
            outputMp4Path,
            "-frames:v",
            "1",
            "-q:v",
            "2",
            destPng,
          ]);
        } catch (stillErr) {
          console.warn(`Could not extract preview still for ${s.id}:`, stillErr);
        }
      })
    );

    const durationSeconds = timeline.frames / 30;
    let publicUrl = `/videos/${projectId}.mp4`;
    const requireBlobUpload =
      process.env.REQUIRE_BLOB_UPLOAD === "true" ||
      process.env.GITHUB_ACTIONS === "true";

    // 6. Upload rendered MP4 to Vercel Blob if configured so Vercel & Instagram can stream it
    let blobToken = (process.env.BLOB_READ_WRITE_TOKEN || "").trim();
    if (blobToken.startsWith("BLOB_READ_WRITE_TOKEN=")) {
      blobToken = blobToken.slice("BLOB_READ_WRITE_TOKEN=".length).trim();
    }
    blobToken = blobToken.replace(/^["']|["']$/g, "").replace(/[\s\r\n]+/g, "");
    if (blobToken && !blobToken.includes("*") && fs.existsSync(outputMp4Path)) {
      try {
        await reportStatus({
          status: "rendering",
          progress: 98,
          stage: "Uploading rendered video to cloud storage...",
        });
        const blob = await put(
          `videos/${projectId}.mp4`,
          fs.createReadStream(outputMp4Path),
          {
            access: "public",
            allowOverwrite: true,
            contentType: "video/mp4",
            multipart: true,
            token: blobToken,
          }
        );
        publicUrl = blob.url;
      } catch (blobErr) {
        if (requireBlobUpload) {
          throw new Error(
            `Vercel Blob upload failed in cloud worker: ${
              blobErr instanceof Error ? blobErr.message : String(blobErr)
            }`
          );
        }
        console.warn(
          "Vercel Blob upload failed; falling back to local /videos/ path:",
          blobErr
        );
      }
    } else if (requireBlobUpload) {
      throw new Error(
        "BLOB_READ_WRITE_TOKEN secret is missing in GitHub Actions repository secrets."
      );
    }

    await reportStatus({
      status: "ready",
      progress: 100,
      stage: "Ready for playback",
      videoUrl: publicUrl,
      duration: durationSeconds,
      aspectRatio,
    });

    return publicUrl;
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error("Remotion render failed:", err);
    await reportStatus({
      status: "failed",
      progress: 0,
      stage: "Render failed",
      error: errorMsg,
    });
    throw err;
  }
}
