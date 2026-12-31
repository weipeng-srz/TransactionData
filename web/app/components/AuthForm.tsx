"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { authDestination, authRequest, passwordHint, passwordValidationMessage, safeAuthReturnPath, type AuthUser } from "../lib/authClient";
import { useAuth } from "./AuthProvider";
import { useAppearance } from "./AppearanceProvider";
import styles from "./Auth.module.css";

export default function AuthForm({ mode }: { mode: "login" | "register" }) {
  const isRegister = mode === "register";
  const { user, refresh } = useAuth();
  const { appearance, toggleAppearance } = useAppearance();
  const router = useRouter();
  // A client navigation can render this form before window.location changes.
  const next = safeAuthReturnPath(useSearchParams().get("next"));
  const [email, setEmail] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field?: string; message: string } | null>(null);

  useEffect(() => { if (user) router.replace(next); }, [user, next, router]);
  useEffect(() => {
    if (error && !error.field && !busy) document.querySelector<HTMLElement>("#auth-error")?.focus();
  }, [error, busy]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (isRegister) {
      const invalid = (field: string, message: string) => {
        setError({ field, message });
        event.currentTarget.querySelector<HTMLInputElement>(`[name="${field}"]`)?.focus();
      };
      if (!displayName.trim()) return invalid("displayName", "请填写你的昵称。");
      const passwordError = passwordValidationMessage(password);
      if (passwordError) return invalid("password", passwordError);
      if (password !== confirmation) return invalid("passwordConfirmation", "两次输入的密码不一致。");
    }
    setBusy(true);
    try {
      const { user: signedIn } = await authRequest<{ user: AuthUser }>(`/api/auth/${mode}`, { method: "POST", body: JSON.stringify({ email: email.trim(), password, ...(isRegister ? { displayName: displayName.trim() } : {}) }) });
      setPassword("");
      setConfirmation("");
      const confirmed = await refresh(true);
      if (!confirmed || confirmed.id !== signedIn.id) {
        throw new Error(isRegister ? "账号已创建，但未能确认登录状态，请前往登录。" : "未能确认登录状态，请检查浏览器是否允许 Cookie 后重试。");
      }
      if (typeof BroadcastChannel !== "undefined") {
        const channel = new BroadcastChannel("trendsight-auth");
        channel.postMessage("session-changed");
        channel.close();
      }
      router.replace(next);
    } catch (reason) {
      setError({ message: reason instanceof Error ? reason.message : "操作未完成，请重试。" });
    } finally {
      setBusy(false);
    }
  };

  const feedback = (field: string) => error?.field === field
    ? <small className={styles.fieldError} role="alert" id="auth-error">{error.message}</small> : null;

  return <main className={styles.authPage} data-mode={mode}>
    <header className={styles.authHeader}>
      <Link className={styles.brand} href="/"><span className={styles.brandMark} aria-hidden="true" />TrendSight</Link>
      <Link className={styles.backLink} href="/">继续查询股票 <span aria-hidden="true">↗</span></Link>
      <button className={styles.appearance} type="button" onClick={toggleAppearance} aria-label={appearance === "dark" ? "切换到浅色模式" : "切换到深色模式"}>
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {appearance === "dark"
            ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5" /></>
            : <path d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z" />}
        </svg>
      </button>
    </header>
    <div className={styles.authLayout}>
      <div className={styles.introduction}>
        <p>跟踪自选与持仓，<br /><strong>回看每次交易。</strong></p>
        <ul className={styles.featureList}>
          <li>
            <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="3" y="7" width="18" height="14" rx="3" /><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M3 12q9 4 18 0M12 12v4" /></svg>
            <span>分市场核对 A 股和美股收益</span>
          </li>
          <li>
            <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></svg>
            <span>按条件选股，对照全球指数</span>
          </li>
          <li>
            <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="5" y="3" width="15" height="18" rx="2" /><path d="M3 8h4m-4 8h4M10 9h6m-6 5h4" /></svg>
            <span>跨设备同步研究和复盘记录</span>
          </li>
        </ul>
      </div>
      <section className={styles.formCard} aria-labelledby="auth-title">
        <h1 id="auth-title">{isRegister ? "创建你的账号" : "登录 TrendSight"}</h1>
        <p className={styles.formIntro}>{isRegister ? "注册并登录" : "登录"}后继续<strong>{authDestination(next)}</strong></p>
        <form onSubmit={submit} className={styles.form} aria-busy={busy} onChange={(event) => {
          const name = event.target.name;
          if (error && (!error.field || name === error.field || (name === "password" && error.field === "passwordConfirmation"))) setError(null);
        }}>
          {error && !error.field && <p id="auth-error" className={styles.error} role="alert" tabIndex={-1}>{error.message}</p>}
          {isRegister && <div className={styles.field}>
            <label htmlFor="auth-name">昵称</label>
            <input id="auth-name" name="displayName" autoComplete="nickname" placeholder="如何称呼你" required maxLength={40}
              value={displayName} onChange={(event) => setDisplayName(event.target.value)} disabled={busy}
              aria-invalid={error?.field === "displayName"} aria-describedby={error?.field === "displayName" ? "auth-error" : undefined} />
            {feedback("displayName")}
          </div>}
          <label className={styles.field}>登录邮箱<input type="email" name="email" autoComplete="username" autoCapitalize="none" spellCheck={false} placeholder="name@example.com"
            required maxLength={254} pattern=".+@.+[.].+" title="请输入完整邮箱，如 name@example.com" value={email} onChange={(event) => setEmail(event.target.value)} disabled={busy} /></label>
          <div className={styles.field}>
            <label htmlFor="auth-password">密码</label>
            <div className={styles.passwordInput}>
              <input id="auth-password" type={showPassword ? "text" : "password"} name="password" autoComplete={isRegister ? "new-password" : "current-password"}
                autoCapitalize="none" spellCheck={false} placeholder={isRegister ? "设置密码" : "输入你的密码"} required minLength={isRegister ? 8 : undefined}
                maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy}
                aria-invalid={error?.field === "password"} aria-describedby={error?.field === "password" ? "auth-error" : isRegister ? "password-help" : undefined} />
              <button type="button" aria-label={`${showPassword ? "隐藏" : "显示"}密码${isRegister ? "和确认密码" : ""}`} aria-controls={isRegister ? "auth-password auth-confirmation" : "auth-password"}
                aria-pressed={showPassword} disabled={busy} onClick={() => setShowPassword(!showPassword)}>{showPassword ? "隐藏" : "显示"}</button>
            </div>
            {isRegister && (feedback("password") ?? <small id="password-help" aria-live="polite" data-confirmed={!!password && !passwordValidationMessage(password) && confirmation === password}>
              {passwordHint(password, error?.field === "passwordConfirmation" ? "" : confirmation)}
            </small>)}
          </div>
          {isRegister && <div className={styles.field}>
            <label htmlFor="auth-confirmation">确认密码</label>
            <input id="auth-confirmation" type={showPassword ? "text" : "password"} name="passwordConfirmation" autoComplete="new-password"
              autoCapitalize="none" spellCheck={false} placeholder="再次输入密码" required minLength={8} maxLength={128}
              value={confirmation} onChange={(event) => setConfirmation(event.target.value)} disabled={busy}
              aria-invalid={error?.field === "passwordConfirmation"} aria-describedby={error?.field === "passwordConfirmation" ? "auth-error" : error?.field === "password" ? undefined : "password-help"} />
            {feedback("passwordConfirmation")}
          </div>}
          <button className={styles.primaryButton} type="submit" disabled={busy}>{busy ? (isRegister ? "正在创建账号…" : "正在登录…") : (isRegister ? "创建账号并登录" : "登录")}</button>
        </form>
        <p className={styles.switchMode}>{isRegister ? "已经有账号？" : "还没有账号？"}<Link href={`/${isRegister ? "login" : "register"}${next !== "/" ? `?next=${encodeURIComponent(next)}` : ""}`}>{isRegister ? "去登录" : "创建账号"} <span aria-hidden="true">→</span></Link></p>
        <p className={styles.authFooter}>未登录也可以查询 A 股与美股行情。</p>
      </section>
    </div>
  </main>;
}
