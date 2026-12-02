import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getProjectById, updateStoryboardScenes } from "@/lib/db/projects";
import { getDatabase, isMongoConfigured } from "@/lib/mongodb";
import { ObjectId } from "mongodb";
import { spawn } from "child_process";
import fs from "fs";
import path from "path";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const { project, storyboard } = await getProjectById(session.userId, id);

  if (!project || !storyboard) {
    return NextResponse.json(
      { error: "Project or storyboard not found" },
      { status: 404 }
    );
  }

  const body = await req.json().catch(() => ({}));
  const voiceId = body.voiceId || project.voiceId || "Q1NHvGuV9SzxtiSnVDEH";
  const voiceName = body.voiceName || project.voiceName || "viraj";
  const musicId = body.musicId || (project as any).musicId || "lofi";
  const aspectRatio = body.aspectRatio || (project as any).aspectRatio || "9:16";

  let activeStoryboard = storyboard;

  // If the user modified scenes on the client and sent them in body.scenes,
  // save them immediately as the newest storyboard version!
  if (Array.isArray(body.scenes) && body.scenes.length > 0) {
    const updated = await updateStoryboardScenes(session.userId, id, body.scenes);
    if (updated) {
      activeStoryboard = updated;
    }
  }

  const projectQuery: Record<string, unknown> = { ownerId: session.userId };
  if (ObjectId.isValid(id)) projectQuery._id = new ObjectId(id);
  else projectQuery._id = id;

  // Update MongoDB status to rendering
  if (isMongoConfigured()) {
    try {
      const db = await getDatabase();
      if (db) {
        await db.collection("projects").updateOne(projectQuery, {
          $set: {
            status: "rendering",
            voiceId,
            voiceName,
            musicId,
            aspectRatio,
            renderProgress: 5,
            renderStage: `Preparing ${aspectRatio} video render with ${voiceName}...`,
            renderError: "",
            updatedAt: new Date(),
          },
        });
      }
    } catch (err) {
      console.warn("Error updating project status to rendering in MongoDB:", err);
    }
  }

  const isCloudRenderMode =
    process.env.VERCEL === "1" || process.env.USE_GITHUB_RENDER === "true";

  if (isCloudRenderMode) {
    const ghToken = (process.env.GITHUB_RENDER_TOKEN || "").trim();
    const ghRepo = (process.env.GITHUB_RENDER_REPO || "Divya-Bhawsar/ai_generator").trim();
    const ghRef = (process.env.GITHUB_RENDER_REF || "main").trim();

    if (!ghToken) {
      const errMsg =
        "Cloud rendering is not configured yet: add GITHUB_RENDER_TOKEN (GitHub PAT with Actions Read & Write) to Vercel Environment Variables.";
      if (isMongoConfigured()) {
        try {
          const db = await getDatabase();
          await db?.collection("projects").updateOne(projectQuery, {
            $set: {
              status: "failed",
              renderProgress: 0,
              renderStage: "Configuration required",
              renderError: errMsg,
              updatedAt: new Date(),
            },
          });
        } catch {
          // ignore
        }
      }
      return NextResponse.json({ error: errMsg }, { status: 400 });
    }

    try {
      const dispatchUrl = `https://api.github.com/repos/${ghRepo}/actions/workflows/render-video.yml/dispatches`;
      const ghRes = await fetch(dispatchUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ghToken}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          "User-Agent": "VidyaMotion-Cloud-Renderer",
        },
        body: JSON.stringify({
          ref: ghRef,
          inputs: {
            project_id: id,
            owner_id: session.userId,
            voice_id: String(voiceId),
            voice_name: String(voiceName),
            music_id: String(musicId),
            aspect_ratio: String(aspectRatio),
          },
        }),
      });

      if (!ghRes.ok) {
        const ghErrBody = await ghRes.text().catch(() => "");
        const errMsg = `Failed to start cloud render worker (GitHub HTTP ${ghRes.status}): ${ghErrBody.slice(0, 220)}`;
        if (isMongoConfigured()) {
          const db = await getDatabase().catch(() => null);
          await db?.collection("projects").updateOne(projectQuery, {
            $set: {
              status: "failed",
              renderProgress: 0,
              renderStage: "Cloud worker dispatch failed",
              renderError: errMsg,
              updatedAt: new Date(),
            },
          });
        }
        return NextResponse.json({ error: errMsg }, { status: 500 });
      }

      if (isMongoConfigured()) {
        const db = await getDatabase().catch(() => null);
        await db?.collection("projects").updateOne(projectQuery, {
          $set: {
            status: "rendering",
            renderProgress: 8,
            renderStage: "Queued on free GitHub Cloud Render Worker (starting in ~30-60s)...",
            renderError: "",
            updatedAt: new Date(),
          },
        });
      }

      return NextResponse.json({
        success: true,
        status: "rendering",
        mode: "github-actions",
        message: "Cloud video rendering started",
        storyboard: activeStoryboard,
      });
    } catch (dispatchErr: unknown) {
      const errMsg =
        dispatchErr instanceof Error
          ? dispatchErr.message
          : "Failed to dispatch cloud render job";
      if (isMongoConfigured()) {
        const db = await getDatabase().catch(() => null);
        await db?.collection("projects").updateOne(projectQuery, {
          $set: {
            status: "failed",
            renderProgress: 0,
            renderStage: "Cloud worker dispatch failed",
            renderError: errMsg,
            updatedAt: new Date(),
          },
        });
      }
      return NextResponse.json({ error: errMsg }, { status: 500 });
    }
  }

  const rendersDir = path.join(process.cwd(), "public", "renders");
  const videosDir = path.join(process.cwd(), "public", "videos");
  fs.mkdirSync(rendersDir, { recursive: true });
  fs.mkdirSync(videosDir, { recursive: true });

  const storyboardPath = path.join(rendersDir, `${id}_storyboard.json`);
  const statusPath = path.join(rendersDir, `${id}_status.json`);
  const outputMp4Path = path.join(videosDir, `${id}.mp4`);

  // Write active storyboard to disk for worker
  fs.writeFileSync(storyboardPath, JSON.stringify(activeStoryboard, null, 2), "utf-8");

  // Initial status for the new render job
  const initialStatus = {
    status: "rendering",
    progress: 5,
    stage: `Starting render with ${voiceName}...`,
    videoUrl: "",
    duration: 0,
    aspectRatio,
    error: "",
  };
  fs.writeFileSync(statusPath, JSON.stringify(initialStatus, null, 2), "utf-8");

  // Spawn Remotion render worker detached in background
  const tsxBin = path.join(process.cwd(), "node_modules", ".bin", "tsx");
  const workerScript = path.join(process.cwd(), "src", "lib", "video", "run_render.ts");
  const binToRun = fs.existsSync(tsxBin) ? tsxBin : "npx";
  const runArgs = fs.existsSync(tsxBin)
    ? [
        workerScript,
        "--project-id", id,
        "--voice-id", voiceId,
        "--voice-name", voiceName,
        "--music-id", musicId,
        "--aspect-ratio", aspectRatio,
        "--storyboard-file", storyboardPath,
        "--output-mp4", outputMp4Path,
        "--status-file", statusPath,
      ]
    : [
        "tsx",
        workerScript,
        "--project-id", id,
        "--voice-id", voiceId,
        "--voice-name", voiceName,
        "--music-id", musicId,
        "--aspect-ratio", aspectRatio,
        "--storyboard-file", storyboardPath,
        "--output-mp4", outputMp4Path,
        "--status-file", statusPath,
      ];

  const logFile = path.join(rendersDir, `${id}_render.log`);
  const logFd = fs.openSync(logFile, "a");

  const child = spawn(
    binToRun,
    runArgs,
    {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ""}`,
      },
    }
  );

  child.unref();

  return NextResponse.json({
    success: true,
    status: "rendering",
    message: "Video rendering started",
    storyboard: activeStoryboard,
  });
}
