import { and, eq } from "drizzle-orm";
import { getDb } from "../../../db/index.ts";
import { accountData } from "../../../db/accountSchema.ts";
import { accountDataMaxBytes, isAccountDataKey, type AccountDataWrite } from "../../lib/accountData.ts";
import { isSameOriginRequest } from "../../lib/authServer.ts";
import { resolveUserKey } from "../../lib/serverIdentity.ts";
import { JOURNAL_STORAGE_KEY, parseJournal } from "../../lib/tradingJournal.ts";

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
type Dependencies = { getDatabase: typeof getDb; identifyUser: typeof resolveUserKey; now: () => string };
const defaults: Dependencies = { getDatabase: getDb, identifyUser: resolveUserKey, now: () => new Date().toISOString() };
const error = (message: string, status: number, code: string) => Response.json({ error: message, code }, { status, headers });
const maxEnvelopeBytes = 4096;
// A one-byte control character can become six bytes in the outer JSON string.
const maxWireBytes = 6 * accountDataMaxBytes + maxEnvelopeBytes;

async function readAccountRequest(request: Request) {
  if (Number(request.headers.get("Content-Length")) > maxWireBytes) return null;
  const reader = request.body?.getReader();
  if (!reader) return { raw: "", bytes: 0 };
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let raw = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      bytes += value?.byteLength ?? 0;
      if (bytes > maxWireBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      try {
        raw += decoder.decode(value, { stream: !done });
      } catch {
        // Invalid UTF-8 must follow the malformed JSON path, never replace
        // bytes in a saved draft. Transport errors still propagate as 503.
        void reader.cancel().catch(() => {});
        return { raw: "", bytes };
      }
      if (done) return { raw, bytes };
    }
  } finally { reader.releaseLock(); }
}

export function createAccountDataHandlers(overrides: Partial<Dependencies> = {}) {
  const dependencies = { ...defaults, ...overrides };
  async function GET(request: Request) {
    try {
      const userId = await dependencies.identifyUser(request);
      if (!userId) return error("请先登录", 401, "UNAUTHENTICATED");
      const params = new URL(request.url).searchParams;
      const expected = params.get("userId");
      if (expected && expected !== userId) return error("登录账号已变化，请重新加载", 401, "ACCOUNT_CHANGED");
      const key = params.get("key");
      if (key !== null && !isAccountDataKey(key)) return error("账户数据键无效", 400, "INVALID_ACCOUNT_DATA");
      const db = await dependencies.getDatabase();
      const owner = eq(accountData.userKey, userId);
      const rows = await db.select().from(accountData).where(key === null ? owner : and(owner, eq(accountData.key, key)));
      return Response.json({ userId, entries: rows.map(({ key, value, revision, mutationId, updatedAt }) => ({ key, value, revision, mutationId, updatedAt })) }, { headers });
    } catch {
      return error("账户数据暂不可用，请稍后重试", 503, "ACCOUNT_DATA_UNAVAILABLE");
    }
  }
  async function PUT(request: Request) {
    if (!isSameOriginRequest(request)) {
      return error("不允许跨站保存账户数据", 403, "INVALID_ORIGIN");
    }
    try {
      const userId = await dependencies.identifyUser(request);
      if (!userId) return error("请先登录", 401, "UNAUTHENTICATED");
      const payload = await readAccountRequest(request);
      if (!payload) return error("账户数据超过保存上限", 413, "PAYLOAD_TOO_LARGE");
      let input: AccountDataWrite;
      try { input = JSON.parse(payload.raw); } catch { return error("请求格式无效", 400, "INVALID_ACCOUNT_DATA"); }
      if (!input || input.userId !== userId) return error("登录账号已变化，请重新加载", 401, "ACCOUNT_CHANGED");
      if (!isAccountDataKey(input.key) || (input.value !== null && typeof input.value !== "string") ||
        !Number.isSafeInteger(input.revision) || input.revision < 0 || typeof input.mutationId !== "string" ||
        !/^[a-zA-Z0-9-]{16,80}$/.test(input.mutationId)) return error("账户数据格式无效", 400, "INVALID_ACCOUNT_DATA");
      const encoder = new TextEncoder();
      if (input.value !== null && encoder.encode(input.value).byteLength > accountDataMaxBytes) return error("账户数据超过保存上限", 413, "PAYLOAD_TOO_LARGE");
      // Charge only the canonical escaped contents to the value. Delimiters,
      // excess whitespace, other fields and noncanonical escapes use the envelope.
      const encodedValueBytes = input.value === null ? 0 : encoder.encode(JSON.stringify(input.value)).byteLength - 2;
      if (payload.bytes - encodedValueBytes > maxEnvelopeBytes) return error("账户数据超过保存上限", 413, "PAYLOAD_TOO_LARGE");
      if (input.key === JOURNAL_STORAGE_KEY && input.value !== null) {
        try { parseJournal(input.value); } catch {
          // Keep the existing journal intact and avoid echoing private journal text in errors.
          return error("复盘数据格式无效，原有记录未被修改", 400, "INVALID_JOURNAL_DATA");
        }
      }
      const db = await dependencies.getDatabase();
      const predicate = and(eq(accountData.userKey, userId), eq(accountData.key, input.key));
      const values = { value: input.value, revision: input.revision + 1, mutationId: input.mutationId, updatedAt: dependencies.now() };
      const changed = input.revision === 0
        ? await db.insert(accountData).values({ userKey: userId, key: input.key, ...values }).onConflictDoNothing().returning()
        : await db.update(accountData).set(values).where(and(predicate, eq(accountData.revision, input.revision))).returning();
      let row = changed[0];
      if (!row) {
        [row] = await db.select().from(accountData).where(predicate).limit(1);
        // Retrying a request whose response was lost must not create a false conflict.
        if (!row || row.mutationId !== input.mutationId || row.value !== input.value) {
          return error("这项数据已在其他窗口修改，当前编辑未覆盖数据库。请备份编辑后重新加载并合并。", 409, "ACCOUNT_DATA_CONFLICT");
        }
      }
      return Response.json({ userId, entry: { key: row.key, value: row.value, revision: row.revision, mutationId: row.mutationId, updatedAt: row.updatedAt } }, { headers });
    } catch {
      return error("账户数据保存失败，请重试", 503, "ACCOUNT_DATA_UNAVAILABLE");
    }
  }
  return { GET, PUT };
}
const handlers = createAccountDataHandlers();
export const GET = handlers.GET;
export const PUT = handlers.PUT;
