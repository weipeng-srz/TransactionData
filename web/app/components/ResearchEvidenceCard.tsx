import type { ResearchEvidence } from "../lib/researchEvidence";
import styles from "./ResearchEvidenceCard.module.css";

export default function ResearchEvidenceCard({ evidence }: { evidence: ResearchEvidence }) {
  return <section className={styles.card} aria-labelledby="research-evidence-heading">
    <header><h2 id="research-evidence-heading">数字核验依据</h2><span>{evidence.scope}</span></header>
    <div className={styles.items}>
      {[evidence.close, evidence.valuation].map(item => <details key={item.title} data-status={item.status}>
        <summary>{item.title}<strong>{item.result}</strong></summary>
        <dl>{item.rows.map(([label, value], i) => <div key={i}>
          <dt>{label}</dt><dd>{value}</dd>
        </div>)}</dl>
      </details>)}
    </div>
    <p>展开查看来源、时间与计算过程。下方「研究工具与历史记录」可导出本次数据版本，采集时间无法证明历史时点已经可见。</p>
  </section>;
}
