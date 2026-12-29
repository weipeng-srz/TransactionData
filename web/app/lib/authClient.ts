import { createRequestDeadline } from "./requestDeadline.ts";

export type AuthUser = {
  id: string;
  email: string;
  displayName: string;
  bio: string;
  createdAt: string;
  updatedAt: string;
};

export class ProfileUpdateError extends Error {
  code: "PROFILE_CONFLICT" | "INVALID_PASSWORD" | "EMAIL_IN_USE";
  current?: AuthUser;
  constructor(message: string, code: ProfileUpdateError["code"], current?: AuthUser) {
    super(message);
    this.code = code;
    this.current = current;
  }
}

/** Return paths must stay within this app, including after URL normalization. */
export function safeAuthReturnPath(value: string | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u001f]/.test(value)) return "/";
  try {
    const url = new URL(value, "https://trendsight.invalid");
    const decodedPath = decodeURIComponent(url.pathname);
    if (url.origin !== "https://trendsight.invalid" || decodedPath.startsWith("//") || /[\\\u0000-\u001f]/.test(decodedPath) || /^\/(login|register)(\/|$)/.test(decodedPath)) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}

async function readAuthResponse(path: string, init?: RequestInit) {
  const deadline = createRequestDeadline(init?.signal ?? undefined, 20_000);
  try {
    return await deadline.run(async () => {
      const response = await fetch(path, {
        ...init,
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json", ...init?.headers },
        signal: deadline.signal,
      });
      deadline.signal.throwIfAborted();
      const data = await response.json().catch(() => null);
      return { response, data };
    });
  } finally { deadline.dispose(); }
}

function validAuthResult(path: string, data: { user?: AuthUser | null; ok?: boolean }) {
  if (path === "/api/auth/logout") return data.ok === true;
  if (path === "/api/auth/me" && data.user === null) return true;
  const user = data.user;
  return user && typeof user.bio === "string" && [user.id, user.email, user.displayName, user.createdAt, user.updatedAt]
    .every((value) => typeof value === "string" && value.trim());
}

export async function authRequest<T>(path: string, init?: RequestInit): Promise<T> {
  // Handle side effects only after the entire response wins the deadline race.
  const { response, data } = await readAuthResponse(path, init);
  if (!response.ok) {
    if (response.status === 429) {
      const retryAfter = response.headers.get("Retry-After");
      const seconds = retryAfter === null ? data?.retryAfterSeconds : /^\d+$/.test(retryAfter) ? Number(retryAfter) : (Date.parse(retryAfter) - Date.now()) / 1000;
      const wait = typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? `请等待 ${Math.ceil(seconds)} 秒后重试。` : "请稍后重试。";
      throw new Error(`${path === "/api/auth/login" ? "登录尝试" : "操作"}过于频繁，已触发安全限流，${wait}`);
    }
    // A failed session probe cannot itself trigger another probe indefinitely.
    if (response.status === 401 && path === "/api/auth/me") return { user: null } as T;
    if (response.status === 401 && typeof window !== "undefined" && !/^\/api\/auth\/(login|register)$/.test(path)) {
      window.dispatchEvent(new Event("account-session-expired"));
    }
    if (path === "/api/auth/profile" && typeof data?.error === "string") {
      if (response.status === 409 && data.code === "PROFILE_CONFLICT" && validAuthResult(path, data)) {
        throw new ProfileUpdateError(data.error, data.code, data.user);
      }
      if ((response.status === 400 && data.code === "INVALID_PASSWORD") || (response.status === 409 && data.code === "EMAIL_IN_USE")) {
        throw new ProfileUpdateError(data.error, data.code);
      }
    }
    throw new Error(data?.error || "暂时无法连接服务器，请稍后重试。");
  }
  if (!data || !validAuthResult(path, data)) throw new Error("服务器返回了无效响应，请重试。");
  return data;
}

export function passwordValidationMessage(password: string): string | null {
  if (password.length < 8 || password.length > 128) return "密码需要 8–128 个字符。";
  if (!/[a-zA-Z]/.test(password) || !/\d/.test(password)) return "密码需要同时包含英文字母和数字。";
  return null;
}

export function authDestination(next: string): string {
  const url = new URL(safeAuthReturnPath(next), "https://trendsight.invalid");
  switch (url.pathname.replace(/\/$/, "")) {
    case "/account": return "管理个人中心";
    case "/review": return "交易复盘";
    case "/screener": return "选股";
    case "/global-markets": return "查看全球市场";
    default: return url.searchParams.has("stock") ? "个股研究" : "使用研究工作台";
  }
}

// Shared by registration and account settings. Keep validation on submit too.
export function passwordHint(password: string, confirmation: string) {
  if (!password) return "8–128 个字符，同时包含英文字母和数字。";
  const reason = passwordValidationMessage(password);
  if (reason) return reason;
  if (!confirmation) return "密码格式符合要求，请再次输入确认。";
  if (password === confirmation) return "两次密码输入一致。";
  return password.startsWith(confirmation) ? "请继续输入确认密码。" : "两次输入的密码不一致。";
}
