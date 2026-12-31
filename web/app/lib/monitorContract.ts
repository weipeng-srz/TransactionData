// Shared by the browser, Worker and the isolated contract checks.
export const briefSchema = "trendsight.brief.v2";
export const qualitySchema = "trendsight-monitor-quality-v1";
export const snapshotTTL = 60_000;
type Build = { commit: string | null; dirty: boolean | null; builtAt: string | null; scheduler: string | null };
declare const __TRENDSIGHT_BUILD__: Build;
export const build: Build = typeof __TRENDSIGHT_BUILD__ === "undefined"
  ? { commit: null, dirty: null, builtAt: null, scheduler: null } : __TRENDSIGHT_BUILD__;

export function releaseInfo(deployedAt?: string) {
  return { ...build, deployedAt: deployedAt && Number.isFinite(Date.parse(deployedAt)) ? deployedAt : null,
    schemas: { brief: briefSchema, quality: qualitySchema } };
}

export async function snapshotId(now: Date, rows: unknown) {
  const stamp = now.valueOf();
  const bytes = new TextEncoder().encode(JSON.stringify([briefSchema, build, stamp, rows]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return stamp + "." + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
}
