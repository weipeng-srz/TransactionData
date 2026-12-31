"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { authRequest, passwordHint, passwordValidationMessage, ProfileUpdateError, type AuthUser } from "../lib/authClient";
import { useUnsavedChanges } from "../hooks/useUnsavedChanges";
import { useAuth } from "./AuthProvider";
import { useAppearance } from "./AppearanceProvider";
import SiteBanner from "./SiteBanner";
import { AccountSyncHistory } from "./AccountSync";
import styles from "./Auth.module.css";

const profileLabels = { displayName: "昵称", email: "登录邮箱", bio: "个人简介" };
type ProfileField = keyof typeof profileLabels;
type ProfileDraft = Partial<Record<ProfileField, { value: string; original: string }>>;

export default function AccountProfile() {
  const { user, refresh, logout, syncStatus } = useAuth();
  const { appearance, toggleAppearance } = useAppearance();
  const router = useRouter();
  // Focus and periodic probes can refresh the user in the middle of an edit.
  // Snapshot each field separately, only when it is first edited.
  const [draft, setDraft] = useState<ProfileDraft>({});
  const [conflict, setConflict] = useState<AuthUser | null>(null);
  const latest = conflict && conflict.id === user?.id ? conflict : user;
  const displayName = draft.displayName?.value ?? latest?.displayName ?? "";
  const email = draft.email?.value ?? latest?.email ?? "";
  const bio = draft.bio?.value ?? latest?.bio ?? "";
  const [emailPassword, setEmailPassword] = useState("");
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const samePassword = !!newPassword && newPassword === currentPassword;
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [profileError, setProfileError] = useState<{ field?: "emailCurrentPassword" | "email" | "displayName"; message: string } | null>(null);
  const [profileMessage, setProfileMessage] = useState("");
  const [passwordError, setPasswordError] = useState<{ field?: string; message: string } | null>(null);
  const [passwordMessage, setPasswordMessage] = useState("");
  const [logoutError, setLogoutError] = useState<{ message: string; waitingForSync: boolean } | null>(null);
  if (logoutError?.waitingForSync && syncStatus === "ready") setLogoutError(null);
  const busy = savingProfile || savingPassword || loggingOut;
  const normalized = { email: email.trim().toLowerCase(), displayName: displayName.trim(), bio: bio.trim() };
  const changed = (Object.keys(profileLabels) as ProfileField[]).filter(field => draft[field] && normalized[field] !== latest?.[field]);
  const conflicts = changed.filter(field => draft[field]?.original !== latest?.[field]);
  const emailChanged = changed.includes("email");
  const profileChanged = changed.length > 0;
  const formWarning = [
    profileChanged && "个人资料尚未保存",
    (currentPassword || newPassword || confirmation) && "密码修改尚未提交",
  ].filter(Boolean).join("，");

  useUnsavedChanges(!!user && !!formWarning && !loggingOut, `${formWarning}。确定放弃修改并离开个人中心吗？`);
  useEffect(() => { if (!user) router.replace("/login?next=%2Faccount"); }, [user, router]);
  useEffect(() => {
    if (profileError && !savingProfile) {
      const target = profileError.field ? `#profile-form [name="${profileError.field}"]` : "#profile-error";
      document.querySelector<HTMLElement>(target)?.focus();
    }
  }, [profileError, savingProfile]);
  useEffect(() => {
    if (passwordError && !passwordError.field && !savingPassword) document.querySelector<HTMLElement>("#new-password-error")?.focus();
  }, [passwordError, savingPassword]);

  const editProfile = (field: ProfileField, value: string) => {
    if (!latest) return;
    const next = { ...draft };
    if (value === latest[field]) delete next[field];
    else next[field] = { value, original: draft[field]?.original ?? latest[field] };
    setDraft(next);
    if (field === "email") setEmailPassword("");
  };

  const saveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!user || !latest || busy || !profileChanged) return;
    setProfileError(null);
    setProfileMessage("");
    if (!displayName.trim()) {
      setProfileError({ field: "displayName", message: "昵称不能为空。" });
      return;
    }
    if (conflicts.length && !window.confirm(`其他窗口已修改${conflicts.map(field => profileLabels[field]).join("、")}。确定以本页输入覆盖上方列出的服务器值吗？`)) return;
    setSavingProfile(true);
    try {
      const { user: updated } = await authRequest<{ user: AuthUser }>("/api/auth/profile", {
        method: "PATCH",
        body: JSON.stringify({
          userId: user.id,
          ...Object.fromEntries(changed.map(field => [field, normalized[field]])),
          expected: Object.fromEntries(changed.map(field => [field, latest[field]])),
          ...(emailChanged ? { currentPassword: emailPassword } : {}),
        }),
      });
      setEmailPassword("");
      if (updated.id !== user.id || (await refresh(true))?.id !== user.id) throw new Error("登录账号已变化，请重新核对个人信息。");
      setDraft({});
      setConflict(null);
      setProfileMessage("个人信息已保存。");
    } catch (reason) {
      if (reason instanceof ProfileUpdateError && reason.current?.id === user.id) {
        const current = reason.current;
        setConflict(current);
        // Keep the 409 snapshot available even if the session probe fails.
        const refreshed = await refresh(true).catch(() => null);
        if (refreshed?.id === user.id) setConflict(null);
        if (changed.every(field => normalized[field] === (refreshed ?? current)[field])) {
          setDraft({});
          setEmailPassword("");
          setProfileMessage("服务器已保存相同内容，无需重复提交。");
        }
      } else {
        const code = reason instanceof ProfileUpdateError ? reason.code : undefined;
        setProfileError({
          field: code === "INVALID_PASSWORD" && emailChanged ? "emailCurrentPassword" : code === "EMAIL_IN_USE" ? "email" : undefined,
          message: reason instanceof Error ? reason.message : "保存失败，请重试。",
        });
      }
    } finally {
      setSavingProfile(false);
    }
  };

  const changePassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!user || busy) return;
    setPasswordError(null);
    setPasswordMessage("");
    const validation = passwordValidationMessage(newPassword) ?? (samePassword ? "新密码不能与当前密码相同。" : null);
    if (validation || newPassword !== confirmation) {
      const field = validation ? "newPassword" : "newPasswordConfirmation";
      setPasswordError({ field, message: validation ?? "两次输入的新密码不一致。" });
      event.currentTarget.querySelector<HTMLInputElement>(`[name="${field}"]`)?.focus();
      return;
    }
    setSavingPassword(true);
    try {
      await authRequest("/api/auth/password", { method: "POST", body: JSON.stringify({ userId: user.id, currentPassword, newPassword }) });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmation("");
      setEmailPassword("");
      // A failed session probe does not undo the confirmed password change.
      const confirmed = await refresh(true).catch(() => null);
      if (confirmed?.id === user.id) setPasswordMessage("密码已更新，其他登录会话已退出。");
      else setPasswordError({ message: "密码已更新，暂未确认登录状态。请刷新页面，如需重新登录请使用新密码。" });
    } catch (reason) {
      setPasswordError({ message: reason instanceof Error ? reason.message : "密码修改失败，请重试。" });
    } finally {
      setSavingPassword(false);
    }
  };

  const signOut = async () => {
    if (busy) return;
    // The workspace sync queue does not include unsubmitted account forms.
    if (formWarning && !window.confirm(`${formWarning}。确定放弃修改并退出登录吗？取消后可继续编辑。`)) return;
    setLoggingOut(true);
    setLogoutError(null);
    try {
      await logout();
      router.replace("/");
    } catch (reason) {
      setLogoutError({
        message: reason instanceof Error ? reason.message : "未能保存数据或退出登录，请重试。",
        waitingForSync: reason instanceof Error && "code" in reason && reason.code === "SYNC_REQUIRED",
      });
      setLoggingOut(false);
    }
  };

  if (!user) return <main className={styles.sessionScreen}><p role="status">正在前往登录页面…</p></main>;
  const registeredAt = new Date(user.createdAt);
  const registeredDate = Number.isNaN(registeredAt.getTime()) ? "—" : new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric", timeZone: "Asia/Shanghai" }).format(registeredAt);

  return <div>
    <SiteBanner activePage="account" appearance={appearance} onToggleAppearance={toggleAppearance} statusText="个人中心" />
    <main className={styles.accountPage}>
      <div className={styles.pageTitle}><h1>个人中心</h1><Link className={styles.backLink} href="/"><span aria-hidden="true">←</span> 返回工作台</Link></div>
      <div className={styles.accountLayout}>
        <aside className={styles.profileSummary} aria-label="账号概览">
          <div className={styles.profileIdentity}>
            <span className={styles.avatar} aria-hidden="true">{Array.from(user.displayName || user.email)[0]?.toUpperCase()}</span>
            <h2>{user.displayName}</h2>
          </div>
          <p className={styles.summaryEmail}>{user.email}</p>
          <div className={styles.accountDetails}>
            <div><span>加入时间</span><strong>{registeredDate}</strong></div>
            <div><span>工作台同步</span><strong data-sync={syncStatus} className={syncStatus === "error" ? styles.errorText : ""}>
              {syncStatus === "saving" ? "正在保存…" : syncStatus === "error" ? "有未同步更改" : syncStatus === "ready" ? "无待同步更改" : "正在读取…"}
            </strong></div>
          </div>
          <nav className={styles.accountNav} aria-label="个人中心分区">
            <a href="#profile-heading">
              <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="8" r="4" /><path d="M4 21a8 7 0 0 1 16 0" /></svg>个人信息
            </a>
            <a href="#data-heading" data-issue={syncStatus === "error"}>
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 10a8 8 0 0 1 14-3l2 3m0-5v5h-5m5 4a8 8 0 0 1-14 3l-2-3m0 5v-5h5" /></svg>
              {syncStatus === "error" ? "查看同步问题" : "数据同步与备份"}
            </a>
            <a href="#password-heading">
              <svg aria-hidden="true" viewBox="0 0 24 24"><rect x="4" y="10" width="16" height="11" rx="2" /><path d="M7 10V8a5 5 0 0 1 10 0v2m-5 4v3" /></svg>登录安全
            </a>
            <a href="#sign-out-heading" title="前往退出登录区域">
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M11 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h6m-1-8h11m-5-5 5 5-5 5" /></svg>退出登录
            </a>
          </nav>
        </aside>
        <div className={styles.accountForms}>
          <section className={styles.accountCard} aria-labelledby="profile-heading">
            <div className={styles.cardHeading}><h2 id="profile-heading">个人信息</h2></div>
            <form id="profile-form" className={styles.form} onSubmit={saveProfile} aria-busy={savingProfile} onChange={(event) => {
              setProfileMessage("");
              if (!profileError?.field || profileError.field === event.target.name || event.target.name === "email") setProfileError(null);
            }}>
              <div className={`${styles.fieldRow} ${styles.profileFields}`}>
                <label className={styles.field}>昵称<input name="displayName" autoComplete="nickname" required maxLength={40} value={displayName} onChange={(event) => editProfile("displayName", event.target.value)} disabled={busy}
                  aria-invalid={profileError?.field === "displayName"} aria-describedby={profileError?.field === "displayName" ? "profile-error" : undefined} /></label>
                <label className={styles.field}>登录邮箱<input name="email" type="email" autoComplete="email" autoCapitalize="none" spellCheck={false} required maxLength={254}
                  pattern=".+@.+[.].+" title="请输入完整邮箱，如 name@example.com" value={email}
                  onChange={(event) => editProfile("email", event.target.value)} disabled={busy}
                  aria-invalid={profileError?.field === "email"} aria-describedby={profileError?.field === "email" ? "profile-error" : undefined} />
                  <small className={styles.emailHint}>{emailChanged ? "修改后，请使用新邮箱登录。" : "修改邮箱需要验证当前密码。"}</small>
                  {emailChanged && email.trim().length > 24 && <small className={styles.emailHint}>新邮箱 <bdi>{email.trim()}</bdi></small>}
                </label>
              </div>
              {emailChanged && <label className={styles.field}>当前密码<input type="password" name="emailCurrentPassword" autoComplete="current-password" required maxLength={128} value={emailPassword} onChange={(event) => setEmailPassword(event.target.value)} disabled={busy}
                aria-invalid={profileError?.field === "emailCurrentPassword"} aria-describedby={profileError?.field === "emailCurrentPassword" ? "profile-error" : undefined} />
                {profileError?.field === "emailCurrentPassword"
                  ? <small id="profile-error" className={styles.fieldError} role="alert">{profileError.message}</small>
                  : <small>修改登录邮箱前，请输入当前密码确认身份。</small>}
              </label>}
              <label className={styles.field}><span className={styles.fieldTitle}>个人简介 <span>{bio.length}/500</span></span><textarea name="bio" rows={2} maxLength={500} placeholder="选填，记录你的研究方向或投资习惯" value={bio} onChange={(event) => editProfile("bio", event.target.value)} disabled={busy} /></label>
              {profileError && profileError.field !== "emailCurrentPassword" && <p id="profile-error" className={styles.error} role="alert" tabIndex={-1}>{profileError.message}</p>}
              {conflicts.length > 0 && latest && <div className={styles.profileConflict} role="alert">
                <strong>其他窗口已修改个人资料。你的输入已保留。</strong>
                {conflicts.map(field => <p key={field}>{profileLabels[field]} · 服务器当前值 <bdi>{latest[field] || "未填写"}</bdi></p>)}
                <button type="button" className={styles.secondaryButton} disabled={busy} onClick={() => {
                  const remaining = { ...draft };
                  for (const field of conflicts) delete remaining[field];
                  if (conflicts.includes("email")) setEmailPassword("");
                  setDraft(remaining);
                  setProfileError(null);
                }}>采用服务器的冲突项</button>
              </div>}
              {profileMessage && <p className={styles.success} role="status">{profileMessage}</p>}
              <div className={styles.formActions}>
                {profileChanged && <>
                  <span className={styles.unsaved}>{savingProfile ? "正在保存资料…" : "资料尚未保存"}</span>
                  <button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => {
                    setDraft({});
                    setEmailPassword(""); setProfileError(null); setProfileMessage("");
                  }}>撤销修改</button>
                </>}
                <button className={styles.primaryButton} type="submit" disabled={busy || !profileChanged}>{savingProfile ? "正在保存…" : conflicts.length ? "覆盖冲突并保存" : "保存个人信息"}</button>
              </div>
            </form>
          </section>
          <AccountSyncHistory />
          <section className={styles.accountCard} aria-labelledby="password-heading">
            <div className={styles.cardHeading}>
              <h2 id="password-heading">登录安全</h2>
              <p>改密后仅保留本次登录，请先保存其他设备上的编辑。</p>
            </div>
            <form className={styles.form} onSubmit={changePassword} aria-busy={savingPassword} onChange={() => { setPasswordMessage(""); setPasswordError(null); }}>
              {passwordError && !passwordError.field && <p id="new-password-error" className={styles.error} role="alert" tabIndex={-1}>{passwordError.message}</p>}
              <div className={`${styles.fieldRow} ${styles.passwordFields}`}>
                <label className={styles.field}>当前密码<input type="password" name="currentPassword" autoComplete="current-password" required maxLength={128} value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} disabled={busy} /></label>
                <label className={styles.field}>新密码<input type="password" name="newPassword" autoComplete="new-password" required minLength={8} maxLength={128}
                  value={newPassword} onChange={(event) => setNewPassword(event.target.value)} disabled={busy}
                  aria-invalid={passwordError?.field === "newPassword"} aria-describedby={passwordError?.field === "newPassword" ? "new-password-error" : "new-password-help"} /></label>
                <label className={styles.field}>确认新密码<input type="password" name="newPasswordConfirmation" autoComplete="new-password" required minLength={8} maxLength={128}
                  value={confirmation} onChange={(event) => setConfirmation(event.target.value)} disabled={busy}
                  aria-invalid={passwordError?.field === "newPasswordConfirmation"} aria-describedby={passwordError?.field === "newPasswordConfirmation" ? "new-password-error" : "new-password-help"} /></label>
              </div>
              <p id="new-password-help" className={styles.helper} aria-live="polite" data-confirmed={!!newPassword && !samePassword && !passwordValidationMessage(newPassword) && confirmation === newPassword}>
                {passwordError?.field ? "8–128 个字符，同时包含英文字母和数字。" : samePassword ? "新密码不能与当前密码相同。" : passwordHint(newPassword, confirmation)}
              </p>
              {passwordError?.field && <p id="new-password-error" className={styles.error} role="alert">{passwordError.message}</p>}
              {passwordMessage && <p className={styles.success} role="status">{passwordMessage}</p>}
              <div className={styles.formActions}><button className={styles.primaryButton} type="submit" disabled={busy}>{savingPassword ? "正在更新…" : "更新密码"}</button></div>
            </form>
          </section>
          <section className={`${styles.accountCard} ${styles.signOutCard}`} aria-labelledby="sign-out-heading">
            <div>
              <h2 id="sign-out-heading">退出登录</h2>
              <p>{formWarning && !busy ? `${formWarning}。如需保留，请先在上方表单中提交。` : "退出前会保存待同步的工作台数据，之后仍可查询股票。"}</p>
              {logoutError && <p className={styles.error} role="alert">{logoutError.message}</p>}
            </div>
            <button className={styles.secondaryButton} type="button" onClick={() => void signOut()} disabled={busy}>{loggingOut ? "正在退出登录…" : "退出登录"}</button>
          </section>
        </div>
      </div>
    </main>
  </div>;
}
