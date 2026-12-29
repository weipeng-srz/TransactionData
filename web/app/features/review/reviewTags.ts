import type { ReviewEntry } from "../../lib/tradingJournal";

export type ReviewTagInputs = { tagInput: string; mistakeInput: string };
export const emptyTagInputs: ReviewTagInputs = { tagInput: "", mistakeInput: "" };

/** Keep unconfirmed text editable. Only normalized arrays enter a journal or draft snapshot. */
export function prepareReviewTags(entry: ReviewEntry, inputs: ReviewTagInputs) {
  const errors: Partial<ReviewTagInputs> = {};
  const additions = inputs.tagInput.split(/[,，、\n]/).map((tag) => tag.trim()).filter(Boolean);
  const mistake = inputs.mistakeInput.trim();
  const tags = additions.length ? [...new Set([...entry.tags, ...additions])] : entry.tags;
  const mistakes = mistake ? [...new Set([...entry.mistakes, mistake])] : entry.mistakes;
  if (inputs.tagInput.trim() && !additions.length) errors.tagInput = "请填写标签内容，或清空分隔符。";
  if (tags.length > 50 || additions.some((tag) => tag.length > 100)) {
    errors.tagInput = "最多 50 个标签，每个不超过 100 字。请调整后再保存。";
  }
  if (mistakes.length > 50 || mistake.length > 100) {
    errors.mistakeInput = "最多 50 个失误标签，每个不超过 100 字。请调整后再保存。";
  }
  return { entry: { ...entry, tags, mistakes }, errors };
}
