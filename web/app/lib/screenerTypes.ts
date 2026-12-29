export type ScreenerMarket = "CN" | "US";
export type ScreenerRecommendation = "强烈关注" | "值得关注" | "观察" | "谨慎";
export type ScreenerSecurityType = "股票" | "ETF" | "杠杆ETF" | "信托";

export type ScanCheckpoint = {
  token: string;
  startedAt: string;
  /** A completed CN round can still be scored for research after its live window. */
  snapshotKind?: "post-close" | "versioned";
  freshUntil?: string;
  expiresAt: string;
  volatile?: boolean;
  completedPages: number;
  totalPages: number;
};

export type ScanProgress = {
  stage: "准备报价" | "行情分页" | "基准与市场数据" | "日 K 评分" | "八维研究" | "汇总候选";
  completed?: number;
  total?: number;
  checkpoint?: ScanCheckpoint;
};
export type ScanReporter = (progress: ScanProgress) => void;

export type ScreenerSampling = {
  cap: number;
  requested?: string[];
  groups: Array<{ label: string; count: number }>;
  excluded: Array<{ label: string; count: number; symbols: string[]; eligible?: boolean }>;
  shortHistory: string[];
  failedHistory: string[];
  basisExcluded: string[];
  researchTimedOut: boolean;
};

export type ScreenerStrategyEvidence = {
  strategy: string;
  sampleSize: number;
  securityCount?: number;
  firstEvent?: string;
  lastEvent?: string;
  winRate1D: number;
  medianReturn1D: number;
  averageReturn3D: number;
  averageMfe3D: number;
  averageMae3D: number;
  window: string;
  methodology: string;
};

export type ScreenerPhaseAssessment = {
  score: number;
  rawScore: number;
  level: "强" | "中" | "弱";
  stage: string;
  actionable: boolean;
  overheat: boolean;
  gateReason: string;
  rankPercentile: number;
  rankLabel: string;
  summary: string;
  features: string[];
  warning: string;
};

export type ScreenerResearchScore = {
  score: number;
  coverage: number;
  modelVersion: string;
  signal: "正向证据较多" | "证据大致均衡" | "风险证据较多" | "数据不足";
  dimensions: Array<{
    key: "trend" | "momentum" | "capital" | "profitability" | "growth" | "valuation" | "sentiment" | "risk";
    label: string;
    score: number;
    coverage: number;
  }>;
};

export type ScreenerOpportunity = {
  market: ScreenerMarket;
  symbol: string;
  name: string;
  exchange: string;
  price: number;
  currency: "CNY" | "USD";
  change: number;
  check?: import("./candidateQuote.ts").CandidateCheck;
  quoteEvidence?: { capturedAt?: string; source: string; tradeDate: string; time: string; session: string; finality: string };
  score: number;
  risk: number;
  riskEvidence?: {
    raw: number;
    penalty: number;
    factors: Array<{ label: string; value: string; points: number }>;
  };
  limitStatus?: { state: "sealed" | "below-limit" | "not-listed" | "unknown"; date: string };
  confidence: number;
  recommendation: ScreenerRecommendation;
  researchScore?: ScreenerResearchScore;
  signal: string;
  strategies: string[];
  sector: string;
  themes: string[];
  streak: number;
  volumeRatio: number;
  turnover: number;
  amount: string;
  amountValue: number;
  marketCap: number;
  closePosition: number;
  return20: number | null;
  benchmarkReturn20: number | null;
  relativeStrength20: number | null;
  securityType: ScreenerSecurityType;
  qualityTier: "standard" | "expanded";
  firstLimit?: string;
  sealStrength?: number;
  limitDetail?: {
    first: string;
    last: string;
    burstCount: number;
    sealFund: string;
    sealFundRatio: number;
    shape: string;
    strength: number;
  };
  reasons: string[];
  risks: string[];
  scoreContributions?: Array<{ label: string; points: number }>;
  factorScores: Array<{ label: string; value: number }>;
  phaseAnalysis: {
    mainUptrend: ScreenerPhaseAssessment;
    accumulation: ScreenerPhaseAssessment;
  };
  plan: {
    watch: string;
    breakout: string;
    stop: string;
    targets: string;
    watchLow: number;
    watchHigh: number;
    breakoutPrice: number;
    reference?: { high: number; from: string; through: string; count: number; quoteHigh: number };
    stopPrice: number;
    targetPrices: number[];
    atr: number;
    atrPercent: number;
    stopDistancePercent: number;
    rewardRisk: number;
    riskPerTradePercent: number;
    suggestedPositionPercent: number;
    trailingStop: string;
    exitRule: string;
  };
  chart: {
    dates: string[];
    prices: number[];
    volumes: number[];
  };
  audit: {
    lastBarDate: string;
    evaluationDate?: string;
    triggerDate?: string;
    priceBasis?: string;
    highs?: { days: number; date: string; high: number; comparison: string }[];
    benchmarkWindow?: { from: string; to: string };
    barCount: number;
    modelVersion: string;
    completeness: number;
    source?: string;
    finality?: string;
  };
};

export type ScreenerTheme = {
  name: string;
  heat: number;
  change: number;
  count: number;
};

export type ScreenerSnapshot = {
  mood: "极强" | "偏强" | "中性" | "偏弱" | "极弱";
  moodScore: number;
  primary: string;
  secondary: string;
  indexEvidence?: string[];
  moodInputs?: string;
  breadthLabel: string;
  breadthValue: string;
  breadthCaption: string;
  event: string;
  liquidity: string;
  riskBudget: "低" | "中" | "中高" | "高";
  riskNote: string;
};

export type ScreenerLadderRow = {
  level: string;
  names: string[];
};

export type ScreenerStructure = {
  title: string;
  badge: string;
  rows: ScreenerLadderRow[];
  stats: Array<{ label: string; value: string }>;
  note: string;
};

export type ScreenerFeed = {
  market: ScreenerMarket;
  tradeDate: string;
  fetchedAt: string;
  quoteStatus: string;
  session?: string;
  delivery?: "fallback";
  source: string;
  sourceLinks: Array<{ label: string; url: string }>;
  snapshot: ScreenerSnapshot;
  brief: { priority: string; summary: string; positiveTag: string; warningTag: string };
  opportunities: ScreenerOpportunity[];
  themes: ScreenerTheme[];
  structure: ScreenerStructure;
  strategyEvidence: ScreenerStrategyEvidence[];
  strategySamples?: import("./strategyEvidence.ts").StrategySamples;
  diagnostics: {
    universeCount: number;
    scannedCount: number;
    beijingCount?: number;
    qualityCount: number;
    expandedQualityCount: number;
    prefilterCount: number;
    analyzedCount: number;
    failedHistoryCount: number;
    requestedPageCount: number;
    failedPageCount: number;
    quoteWarnings?: string[];
    checkpoint?: ScanCheckpoint;
    round?: ScanCheckpoint;
    /** Read-only ranking. Its public version cannot resume a browser scan. */
    monitor?: Omit<ScanCheckpoint, "token"> & {
      version: string;
      freshUntil: string;
      batches: number;
      finished: boolean;
      latestVersion: string;
      finishedVersion?: string;
    };
    roundUnavailable?: boolean;
    resumedFrom?: string;
    sampling?: ScreenerSampling;
    failedStage?: ScanProgress["stage"];
    incomplete: boolean;
    warnings: string[];
    historyWindowDays: number;
    modelVersion: string;
    delayed: boolean;
  };
};
