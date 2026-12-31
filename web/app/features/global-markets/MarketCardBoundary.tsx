"use client";

import { Component, type ReactNode } from "react";
import styles from "./GlobalWorkspace.module.css";

type CardProps = { name: string; snapshot: string; onRetry: () => void; children: ReactNode };

/** Leave the other markets and navigation mounted if one card cannot render. */
export default class MarketCardBoundary extends Component<CardProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(previous: CardProps) {
    if (this.state.failed && this.props.snapshot !== previous.snapshot) this.setState({ failed: false });
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <section className={styles.cardIssue} role="status">
      <span>{this.props.name}暂时无法显示，其他市场仍可查看。</span>
      <button type="button" onClick={() => {
        this.setState({ failed: false });
        this.props.onRetry();
      }}>重试{this.props.name}</button>
    </section>;
  }
}
