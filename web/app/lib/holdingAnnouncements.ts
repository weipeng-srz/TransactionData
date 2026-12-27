import { equitySessionClose } from "./equitySessions.ts";
import { exchangeClock } from "./quoteEvidence.ts";

export type AnnouncementStage = "proposal" | "vote" | "approved" | "implemented" | "unknown";

export type HoldingAnnouncement = {
  id: string;
  title: string;
  url: string;
  disclosureDate: string;
  publishedAt: string | null;
  stage: AnnouncementStage;
  update: boolean;
  eventType?: "prior-repurchase-cancellation";
  disclosures?: Array<{ id: string; title: string; url: string; disclosureDate: string; publishedAt: string | null; stage: AnnouncementStage }>;
};

export type HoldingAnnouncementFeed = {
  state: "ready" | "not-covered";
  from: string;
  to: string;
  truncated: boolean;
  items: HoldingAnnouncement[];
};

const officialAttachment = /^\/finalpage\/\d{4}-\d{2}-\d{2}\/\d{6,20}\.pdf$/i;

function canonicalAttachment(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const url = new URL(value, "https://static.cninfo.com.cn/");
    if (url.host !== "static.cninfo.com.cn" || url.username || url.password
      || !["https:", "http:"].includes(url.protocol) || !officialAttachment.test(url.pathname)) return "";
    return `https://static.cninfo.com.cn${url.pathname}`;
  } catch {
    return "";
  }
}

// Check the negative wording before matching the embedded positive phrase.
// A regulator or document name can separate "未取得" and "核准批复".
const approvalDenied = /(?:未|没有|无法)(?:能)?(?:(?:审议|表决|审核)?通过|获批|(?:取得|获得|获|收到)[^，。；、]{0,40}(?:核准|批准|批复|注册证))|不予(?:批准|核准)/;

function classifyStage(title: string): Pick<HoldingAnnouncement, "stage" | "update"> {
  const update = /进展|进度|更正|修订|延期|补充|调整|更新/.test(title);
  if (approvalDenied.test(title) || /(未|没有|无法)(能|取得|获得|完成|予以)?(通过|获批|批准|核准|实施|完成|交割|过户)|终止|撤回|取消/.test(title)) {
    return { stage: "unknown", update };
  }
  let stage: AnnouncementStage = "unknown";
  if (/实施(结果|完毕|完成)|完成(实施|过户|交割|工商变更登记)|注销(完成|完毕)|完成.{0,30}注销|权益分派实施公告|协议生效的公告|授予限制性股票的公告/.test(title)) stage = "implemented";
  else if (/审议通过|表决通过|同意.{0,80}注册的批复|获得.{0,20}(核准|批准)|取得.{0,30}(核准|批复)|获批|收到.{0,40}(批准|核准)文件/.test(title)) stage = "approved";
  else if (/股东(大)?会决议公告|股东(大)?会表决结果|提交.{0,25}审议|关于审议/.test(title)) stage = "vote";
  else if (!update && /预案|拟(收购|购买|出售|投资|发行|变更|转让|回购|签署)|筹划.{0,30}(重组|收购|发行)/.test(title)) stage = "proposal";
  return { stage, update };
}

type AnnouncementRow = { secCode?: unknown; announcementId?: unknown; announcementTitle?: unknown; adjunctUrl?: unknown; announcementTime?: unknown };

// Only cross publication dates with evidence stronger than a topic or similar title.
export function disclosureIdentity(rawTitle: string): string | null {
  const title = rawTitle.normalize("NFKC").replace(/\s+/g, "");
  const deals = title.match(/(?:收购|购买|出售|转让)[\p{L}\p{N}·]{2,48}?(?:公司|合伙企业)(?:全部|\d+(?:\.\d+)?%)(?:股权|股份)/gu);
  if (deals?.length === 1) return `deal:${deals[0]}`;
  const filing = title.match(/公告编号:?\d{4}[-—]\d{1,6}(?!\d)/g);
  return filing?.length === 1 ? `filing:${filing[0].replace(":", "").replace("—", "-")}` : null;
}

function disclosureEventKey(item: HoldingAnnouncement) {
  return disclosureIdentity(item.title) ?? `${item.disclosureDate}|${item.title.normalize("NFKC").replace(/\s+/g, "")}`;
}

function consolidateDisclosures(items: HoldingAnnouncement[]): HoldingAnnouncement[] {
  const grouped = new Map<string, HoldingAnnouncement[]>();
  for (const item of items) {
    const key = disclosureEventKey(item);
    const existing = grouped.get(key);
    if (existing) existing.push(item);
    else grouped.set(key, [item]);
  }
  return [...grouped.values()].map((documents) => {
    if (documents.length === 1) return documents[0];
    const chronological = [...documents].sort((a, b) => a.disclosureDate.localeCompare(b.disclosureDate)
      || (a.publishedAt ?? "").localeCompare(b.publishedAt ?? ""));
    const earliest = chronological[0];
    const latest = chronological.at(-1)!;
    return {
      ...latest, disclosureDate: earliest.disclosureDate, publishedAt: earliest.publishedAt,
      disclosures: chronological.map(({ id, title, url, disclosureDate, publishedAt, stage }) => ({ id, title, url, disclosureDate, publishedAt, stage })),
    };
  });
}

export function parseCninfoAnnouncements(value: unknown, code: string, from: string, to: string, now = new Date()): HoldingAnnouncementFeed {
  if (!value || typeof value !== "object" || !("announcements" in value) || !("totalRecordNum" in value)
    || typeof value.totalRecordNum !== "number" || !Number.isSafeInteger(value.totalRecordNum)
    || (value.announcements !== null && !Array.isArray(value.announcements))
    || value.totalRecordNum < (value.announcements?.length ?? 0)
    || (value.announcements === null && value.totalRecordNum !== 0)) throw new Error("公告查询返回格式异常");
  const byIdentity = new Map<string, HoldingAnnouncement>();
  const byUrl = new Map<string, HoldingAnnouncement>();
  const conflicts = new Set<HoldingAnnouncement>();
  let verifiedRows = 0;
  for (const raw of value.announcements ?? []) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as AnnouncementRow;
    if (row.secCode !== code || typeof row.announcementTitle !== "string" || typeof row.announcementTime !== "number"
      || !Number.isSafeInteger(row.announcementTime)) continue;
    const id = typeof row.announcementId === "string" ? row.announcementId : "";
    const url = canonicalAttachment(row.adjunctUrl);
    const title = row.announcementTitle.replace(/<\/?em(?: [^>]+)?>/gi, "").trim();
    const stamp = new Date(row.announcementTime);
    if (!/^\d{6,20}$/.test(id) || !url || !title || !Number.isFinite(stamp.getTime())) continue;
    const { date, time } = exchangeClock("CN", stamp);
    if (date < from || date > to || stamp > now) continue;
    verifiedRows++;
    // The historical index often encodes publication dates as local midnight.
    // Its storageTime is an ingestion field and cannot replace public disclosure time.
    const publishedAt = time !== "00:00:00" ? stamp.toISOString() : null;
    const oldCancellation = /注销.{0,12}(?:(?:已|此前|前期|前次)?回购(?:的)?股份|回购专用证券账户)|(?:已|前次|此前)回购(?:的)?股份.{0,12}注销|回购股份注销/.test(title);
    const candidate: HoldingAnnouncement = { id, title, url, disclosureDate: date, publishedAt, ...classifyStage(title),
      ...(oldCancellation ? { eventType: "prior-repurchase-cancellation" as const } : {}) };
    const sameUrl = byUrl.get(url);
    const prior = byIdentity.get(id) ?? sameUrl;
    if (prior) {
      // A changed title on one filing is not proof that the later development
      // was known at the earlier timestamp. Quarantine it in either input order.
      if ((sameUrl && sameUrl !== prior)
        || prior.title.normalize("NFKC").replace(/\s+/g, "") !== title.normalize("NFKC").replace(/\s+/g, "")) {
        conflicts.add(prior);
        if (sameUrl) conflicts.add(sameUrl);
      } else if (date < prior.disclosureDate || (date === prior.disclosureDate && publishedAt && (!prior.publishedAt || publishedAt < prior.publishedAt))) {
        prior.publishedAt = publishedAt;
        prior.disclosureDate = date;
      }
      byIdentity.set(id, prior);
      byUrl.set(url, prior);
    } else {
      byIdentity.set(id, candidate);
      byUrl.set(url, candidate);
    }
  }
  const documents = [...new Set(byIdentity.values())].filter(item => !conflicts.has(item));
  const items = consolidateDisclosures(documents).sort((a, b) => b.disclosureDate.localeCompare(a.disclosureDate)
    || (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
  // Count before deduplication. Dropped or missing filings cannot establish
  // an absence of news for screening, but verified siblings remain readable.
  const truncated = conflicts.size > 0 || ("hasMore" in value && value.hasMore === true) || value.totalRecordNum > verifiedRows;
  return { state: "ready", from, to, truncated, items };
}

export function compareAnnouncementToSignal(item: Pick<HoldingAnnouncement, "id" | "disclosures" | "publishedAt">, date: string, time: string): string {
  const headline = item.disclosures?.find((document) => document.id === item.id) ?? item;
  if (!headline.publishedAt) return "分钟先后待核验";
  const clock = exchangeClock("CN", new Date(headline.publishedAt));
  const signalTime = time || equitySessionClose("CN", date)?.slice(0, 5);
  if (!signalTime) return "先后待核验";
  const published = `${clock.date} ${clock.time.slice(0, 5)}`;
  const signal = `${date} ${signalTime}`;
  return published === signal ? "与信号同分钟" : published < signal ? "早于信号 K 线时间" : "晚于信号 K 线时间";
}

export const announcementStageLabels: Record<AnnouncementStage, string> = {
  proposal: "拟议", vote: "审议", approved: "通过", implemented: "实施", unknown: "阶段待核验",
};

export function disclosureStageText(title: string): string {
  const { stage, update } = classifyStage(title);
  if (stage !== "unknown") return announcementStageLabels[stage] + (update ? " · 进展或修订" : "");
  if (/更正|修订|补充/.test(title)) return "更正或补充";
  if (/终止|撤回|取消/.test(title)) return "涉及终止或撤回";
  if (approvalDenied.test(title)) return "尚未通过";
  return update ? "进展" : "";
}
