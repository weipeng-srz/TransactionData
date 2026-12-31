"use client";

import { useEffect, useState } from "react";

type Replay = typeof import("./MinuteReplay").default;

// The timeline must remain readable even if its optional replay chunk fails.
export default function TimelineReplay({ userId }: { userId: string }) {
  const [Panel, setPanel] = useState<Replay | "failed" | null>(null);
  useEffect(() => {
    if (Panel !== null) return;
    let current = true;
    void import("./MinuteReplay").then(
      module => { if (current) setPanel(() => module.default); },
      () => { if (current) setPanel("failed"); },
    );
    return () => { current = false; };
  }, [Panel]);
  if (Panel === "failed") return <p role="status">
    分钟回放加载失败。<button type="button" onClick={() => setPanel(null)}>重试加载</button>
  </p>;
  return Panel ? <Panel userId={userId} /> : <p role="status">正在加载分钟回放…</p>;
}
