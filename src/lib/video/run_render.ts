import fs from "fs";
import path from "path";
import { parseArgs } from "util";
import { ObjectId } from "mongodb";
import { getDatabase, getMongoClient, isMongoConfigured } from "../mongodb";
import { runRemotionRenderJob, type RenderStatusPayload } from "./render_engine";

function buildProjectFilter(projectId: string, ownerId?: string) {
  const filter: Record<string, unknown> = {};
  if (ownerId) filter.ownerId = ownerId;
  filter._id = ObjectId.isValid(projectId) ? new ObjectId(projectId) : projectId;
  return filter;
}

async function syncProjectRenderToDb(
  projectId: string,
  ownerId: string | undefined,
  data: RenderStatusPayload
) {
  if (!isMongoConfigured()) return;
  const db = await getDatabase();
  if (!db) return;

  const updateFields: Record<string, unknown> = {
    status: data.status === "ready" ? "ready" : data.status === "failed" ? "failed" : "rendering",
    renderProgress: data.progress,
    renderStage: data.stage,
    updatedAt: new Date(),
  };

  if (data.aspectRatio) {
    updateFields.aspectRatio = data.aspectRatio;
  }
  if (data.status === "ready" && data.videoUrl) {
    updateFields.videoUrl = data.videoUrl;
    updateFields.durationSeconds = data.duration || 0;
    updateFields.renderError = "";
  } else if (data.status === "failed") {
    updateFields.renderError = data.error || "Cloud render failed";
  }

  await db
    .collection("projects")
    .updateOne(buildProjectFilter(projectId, ownerId), { $set: updateFields });
}

async function loadProjectAndStoryboardFromDb(projectId: string, ownerId?: string) {
  if (!isMongoConfigured()) {
    throw new Error("MONGODB_URI is not configured.");
  }
  const db = await getDatabase();
  if (!db) {
    throw new Error("Unable to connect to MongoDB.");
  }

  const project = await db
    .collection("projects")
    .findOne(buildProjectFilter(projectId, ownerId));
  if (!project) {
    throw new Error(`Project ${projectId} not found in MongoDB.`);
  }

  const projectIdQuery = ObjectId.isValid(projectId)
    ? { $in: [projectId, new ObjectId(projectId)] }
    : projectId;
  const sbFilter: Record<string, unknown> = { projectId: projectIdQuery };
  if (ownerId) sbFilter.ownerId = ownerId;

  const storyboards = await db
    .collection("storyboards")
    .find(sbFilter)
    .sort({ version: -1 })
    .limit(1)
    .toArray();

  if (storyboards.length === 0) {
    throw new Error(`No storyboard found for project ${projectId}.`);
  }

  return { project, storyboard: storyboards[0] };
}

async function main() {
  const { values } = parseArgs({
    options: {
      "project-id": { type: "string" },
      "owner-id": { type: "string" },
      "voice-id": { type: "string" },
      "voice-name": { type: "string" },
      "music-id": { type: "string" },
      "aspect-ratio": { type: "string" },
      "storyboard-file": { type: "string" },
      "output-mp4": { type: "string" },
      "status-file": { type: "string" },
      "from-db": { type: "boolean", default: false },
      "sync-db": { type: "boolean", default: false },
      "mark-failed": { type: "boolean", default: false },
      error: { type: "string" },
    },
  });

  const projectId = values["project-id"];
  const ownerId = values["owner-id"];

  if (!projectId) {
    console.error("Missing required --project-id argument");
    process.exit(1);
  }

  if (values["mark-failed"]) {
    await syncProjectRenderToDb(projectId, ownerId, {
      status: "failed",
      progress: 0,
      stage: "Render failed",
      error: values.error || "Cloud render workflow failed before completion.",
    });
    const client = await getMongoClient().catch(() => null);
    await client?.close().catch(() => {});
    process.exit(0);
  }

  const fromDb = Boolean(values["from-db"]) || !values["storyboard-file"];
  const syncDb = Boolean(values["sync-db"]) || fromDb;

  let storyboard: { title: string; scenes: Array<Record<string, any>> };
  let dbProject: Record<string, any> | null = null;

  if (fromDb) {
    const loaded = await loadProjectAndStoryboardFromDb(projectId, ownerId);
    dbProject = loaded.project;
    storyboard = {
      title: loaded.storyboard.title || loaded.project.title || "VidyaMotion Explainer",
      scenes: loaded.storyboard.scenes || [],
    };
  } else {
    const storyboardFile = values["storyboard-file"]!;
    const storyboardRaw = fs.readFileSync(storyboardFile, "utf-8");
    storyboard = JSON.parse(storyboardRaw);
  }

  const outputMp4 =
    values["output-mp4"] ||
    path.join(process.cwd(), "public", "videos", `${projectId}.mp4`);
  const statusFile =
    values["status-file"] ||
    path.join(process.cwd(), "public", "renders", `${projectId}_status.json`);

  const voiceId = values["voice-id"] || dbProject?.voiceId || "Q1NHvGuV9SzxtiSnVDEH";
  const voiceName = values["voice-name"] || dbProject?.voiceName || "viraj";
  const musicId = values["music-id"] || dbProject?.musicId || "lofi";
  const aspectRatio =
    ((values["aspect-ratio"] || dbProject?.aspectRatio) as "9:16" | "16:9" | "1:1") ||
    "9:16";

  console.log(`Starting Remotion Render for project ${projectId} (fromDb=${fromDb})...`);

  let lastDbSyncTime = 0;
  let lastDbProgress = -1;
  let pendingDbSync: Promise<void> = Promise.resolve();

  const onStatus = syncDb
    ? async (data: RenderStatusPayload) => {
        const isTerminal = data.status === "ready" || data.status === "failed";
        const now = Date.now();
        const progressDelta = Math.abs(data.progress - lastDbProgress);
        if (!isTerminal && now - lastDbSyncTime < 2500 && progressDelta < 5) {
          return;
        }
        lastDbSyncTime = now;
        lastDbProgress = data.progress;

        pendingDbSync = pendingDbSync
          .then(() => syncProjectRenderToDb(projectId, ownerId, data))
          .catch((err) => console.warn("MongoDB progress sync warning:", err));

        if (isTerminal) {
          await pendingDbSync;
        }
      }
    : undefined;

  try {
    await runRemotionRenderJob({
      projectId,
      storyboard,
      voiceId,
      voiceName,
      musicId,
      aspectRatio,
      outputMp4Path: outputMp4,
      statusFilePath: statusFile,
      onStatus,
    });
    await pendingDbSync;
    console.log(`Remotion Render completed for project ${projectId}.`);
  } finally {
    const client = await getMongoClient().catch(() => null);
    await client?.close().catch(() => {});
  }
}

main()
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error("Render runner error:", err);
    const client = await getMongoClient().catch(() => null);
    await client?.close().catch(() => {});
    process.exit(1);
  });
