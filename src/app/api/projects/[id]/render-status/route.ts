import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth";
import { getDatabase, isMongoConfigured } from "@/lib/mongodb";
import { ObjectId } from "mongodb";
import fs from "fs";
import path from "path";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const statusPath = path.join(process.cwd(), "public", "renders", `${id}_status.json`);
  const isVercel = process.env.VERCEL === "1";

  // Local dev server: read live local status file if present
  if (!isVercel && fs.existsSync(statusPath)) {
    try {
      const raw = fs.readFileSync(statusPath, "utf-8");
      const data = JSON.parse(raw);

      // If ready, sync with MongoDB
      if (data.status === "ready" && data.videoUrl && isMongoConfigured()) {
        try {
          const db = await getDatabase();
          if (db) {
            const q: Record<string, unknown> = { ownerId: session.userId };
            if (ObjectId.isValid(id)) q._id = new ObjectId(id);
            else q._id = id;

            await db.collection("projects").updateOne(q, {
              $set: {
                status: "ready",
                videoUrl: data.videoUrl,
                durationSeconds: data.duration,
                renderProgress: 100,
                renderStage: "Ready for playback",
                renderError: "",
                ...(data.aspectRatio ? { aspectRatio: data.aspectRatio } : {}),
                updatedAt: new Date(),
              },
            });
          }
        } catch (err) {
          console.warn("Error updating project ready state in MongoDB:", err);
        }
      }

      return NextResponse.json(data);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Error reading status";
      return NextResponse.json({ error: msg }, { status: 500 });
    }
  }

  // Cloud / Vercel mode (or fallback): read live render status from MongoDB
  if (isMongoConfigured()) {
    try {
      const db = await getDatabase();
      if (db) {
        const q: Record<string, unknown> = { ownerId: session.userId };
        if (ObjectId.isValid(id)) q._id = new ObjectId(id);
        else q._id = id;

        const project = await db.collection("projects").findOne(q);
        if (project) {
          if (project.status === "ready" && project.videoUrl) {
            return NextResponse.json({
              status: "ready",
              progress: 100,
              stage: project.renderStage || "Ready for playback",
              videoUrl: project.videoUrl,
              duration: project.durationSeconds || 0,
              aspectRatio: project.aspectRatio || "9:16",
              error: "",
            });
          }
          if (project.status === "failed") {
            return NextResponse.json({
              status: "failed",
              progress: 0,
              stage: project.renderStage || "Render failed",
              videoUrl: "",
              duration: 0,
              aspectRatio: project.aspectRatio || "9:16",
              error: project.renderError || "Cloud render failed",
            });
          }
          if (project.status === "rendering") {
            return NextResponse.json({
              status: "rendering",
              progress: project.renderProgress ?? 8,
              stage:
                project.renderStage ||
                "Rendering on free GitHub Cloud Render Worker...",
              videoUrl: "",
              duration: 0,
              aspectRatio: project.aspectRatio || "9:16",
              error: "",
            });
          }
        }
      }
    } catch (err) {
      console.warn("Error reading render status from MongoDB:", err);
    }
  }

  return NextResponse.json({
    status: "idle",
    progress: 0,
    stage: "Not rendered yet",
    videoUrl: "",
    duration: 0,
  });
}
