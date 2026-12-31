import styles from "./RiskShareBar.module.css";

/** One full track represents 100%. Only the graphic saturates. */
export default function RiskShareBar({ value, kind }: { value: number | null; kind: "weight" | "risk" }) {
  if (value === null || !Number.isFinite(value)) {
    return <span className={styles.missing} title={kind === "risk" ? "风险贡献无定义" : "资金占比不可用"}>—</span>;
  }
  const percent = (value * 100).toFixed(2) + "%";
  const magnitude = Math.abs(value);
  const description = kind === "weight" ? "资金占比" : value < 0 ? "负贡献抵消波动" : "风险贡献";
  return <span className={styles.share} data-kind={kind} data-negative={value < 0} data-overflow={magnitude > 1}
    title={description + " " + percent + (magnitude > 1 ? "，斜纹表示绝对值超过 100%" : "")}>
    {percent}
    <span className={styles.track} aria-hidden="true">
      <span style={{ width: Math.min(1, magnitude) * 100 + "%" }} />
    </span>
  </span>;
}
