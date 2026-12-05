export type IndicatorCategory =
  | 'All'
  | 'Moving Averages'
  | 'Bands & Channels'
  | 'Oscillators'
  | 'Trend'
  | 'Volatility'
  | 'Volume'
  | 'Overlays'
  | 'Compare & Correlation';

export const INDICATOR_CATEGORIES: IndicatorCategory[] = [
  'All',
  'Moving Averages',
  'Bands & Channels',
  'Oscillators',
  'Trend',
  'Volatility',
  'Volume',
  'Overlays',
  'Compare & Correlation',
];

interface IndicatorMeta {
  category: Exclude<IndicatorCategory, 'All'>;
  keywords: string[];
  popularRank?: number;
}

const CATALOG_META: Record<string, IndicatorMeta> = {
  // Moving Averages
  'moving-average': { category: 'Moving Averages', keywords: ['ma', 'sma', 'ema', 'wma', 'vwma', 'hull', 'hma', 'dema', 'tema', 'average'], popularRank: 1 },
  sma: { category: 'Moving Averages', keywords: ['simple moving average', 'ma', 'sma'], popularRank: 2 },
  ema: { category: 'Moving Averages', keywords: ['exponential moving average', 'ma', 'ema'], popularRank: 3 },
  rma: { category: 'Moving Averages', keywords: ['wilder', 'smma', 'smoothed moving average', 'rma'] },
  zlema: { category: 'Moving Averages', keywords: ['zero lag', 'exponential', 'zlema', 'ma'] },
  vidya: { category: 'Moving Averages', keywords: ['variable index dynamic average', 'vidya', 'cmo'] },
  lsma: { category: 'Moving Averages', keywords: ['least squares', 'linear regression curve', 'lsma'] },
  'linear-regression-slope': { category: 'Moving Averages', keywords: ['linreg', 'slope', 'regression'] },
  'ma-envelope': { category: 'Moving Averages', keywords: ['envelope', 'moving average', 'channel'] },
  'ma-cross': { category: 'Moving Averages', keywords: ['cross', 'golden cross', 'death cross', 'sma'] },
  'ema-cross': { category: 'Moving Averages', keywords: ['cross', 'ema', 'exponential'] },
  'ma-with-ema-cross': { category: 'Moving Averages', keywords: ['ma', 'ema', 'cross'] },
  'moving-average-double': { category: 'Moving Averages', keywords: ['double', '2 ma', 'ribbon', 'ma'] },
  'moving-average-triple': { category: 'Moving Averages', keywords: ['triple', '3 ma', 'ribbon', 'ma'] },
  'moving-average-multiple': { category: 'Moving Averages', keywords: ['multiple', 'ribbon', 'ma'] },
  'guppy-multiple-moving-average': { category: 'Moving Averages', keywords: ['gmma', 'guppy', 'ema', 'ribbon'] },

  // Bands & Channels
  'bollinger-bands': { category: 'Bands & Channels', keywords: ['bb', 'boll', 'bands', 'stddev', 'volatility'], popularRank: 4 },
  'percent-b': { category: 'Bands & Channels', keywords: ['bb', '%b', 'bollinger', 'percent b'] },
  bandwidth: { category: 'Bands & Channels', keywords: ['bbw', 'bb', 'bollinger', 'width', 'squeeze'] },
  'keltner-channels': { category: 'Bands & Channels', keywords: ['kc', 'keltner', 'atr', 'channel', 'bands'] },
  'donchian-channels': { category: 'Bands & Channels', keywords: ['dc', 'donchian', 'turtle', 'channel', 'breakout'] },
  'moving-average-channel': { category: 'Bands & Channels', keywords: ['mac', 'channel', 'high', 'low', 'ma'] },
  'standard-error-bands': { category: 'Bands & Channels', keywords: ['seb', 'regression', 'bands'] },
  'volatility-index': { category: 'Bands & Channels', keywords: ['rvi', 'vix', 'volatility'] },
  'chandelier-exit': { category: 'Bands & Channels', keywords: ['ce', 'trailing stop', 'atr', 'exit'] },
  'chande-kroll-stop': { category: 'Bands & Channels', keywords: ['cks', 'stop', 'atr', 'chande'] },
  supertrend: { category: 'Bands & Channels', keywords: ['trend', 'atr', 'trailing', 'supertrend'], popularRank: 9 },
  'williams-alligator': { category: 'Bands & Channels', keywords: ['jaw', 'teeth', 'lips', 'bill williams'] },
  'gator-oscillator': { category: 'Bands & Channels', keywords: ['alligator', 'bill williams', 'histogram'] },

  // Oscillators
  rsi: { category: 'Oscillators', keywords: ['relative strength index', 'overbought', 'oversold', 'momentum'], popularRank: 5 },
  stochastic: { category: 'Oscillators', keywords: ['stoch', '%k', '%d', 'slow stochastic', 'momentum'], popularRank: 6 },
  'stochastic-rsi': { category: 'Oscillators', keywords: ['stoch rsi', 'stochrsi', 'rsi', 'stochastic'], popularRank: 11 },
  macd: { category: 'Oscillators', keywords: ['moving average convergence divergence', 'signal', 'histogram'], popularRank: 7 },
  ppo: { category: 'Oscillators', keywords: ['percentage price oscillator', 'macd'] },
  'awesome-oscillator': { category: 'Oscillators', keywords: ['ao', 'bill williams', 'momentum'] },
  'accelerator-oscillator': { category: 'Oscillators', keywords: ['ac', 'bill williams'] },
  'commodity-channel-index': { category: 'Oscillators', keywords: ['cci', 'commodity'] },
  'williams-percent-r': { category: 'Oscillators', keywords: ['wpr', '%r', 'williams r'] },
  'chande-momentum-oscillator': { category: 'Oscillators', keywords: ['cmo', 'chande'] },
  'connors-rsi': { category: 'Oscillators', keywords: ['crsi', 'connors', 'rsi'] },
  'fisher-transform': { category: 'Oscillators', keywords: ['fisher', 'ehlers'] },
  trix: { category: 'Oscillators', keywords: ['triple exponential', 'oscillator'] },
  'true-strength-index': { category: 'Oscillators', keywords: ['tsi', 'momentum'] },
  'smi-ergodic': { category: 'Oscillators', keywords: ['smi', 'ergodic', 'blau'] },
  'schaff-trend-cycle': { category: 'Oscillators', keywords: ['stc', 'cycle', 'macd'] },
  'know-sure-thing': { category: 'Oscillators', keywords: ['kst', 'pring', 'roc'] },
  'coppock-curve': { category: 'Oscillators', keywords: ['coppock', 'roc', 'wma'] },
  'detrended-price-oscillator': { category: 'Oscillators', keywords: ['dpo', 'cycle'] },
  'rate-of-change': { category: 'Oscillators', keywords: ['roc', 'momentum', 'change'] },
  'ultimate-oscillator': { category: 'Oscillators', keywords: ['uo', 'larry williams'] },
  'relative-vigor-index': { category: 'Oscillators', keywords: ['rvi', 'vigor'] },
  'relative-volatility-index': { category: 'Oscillators', keywords: ['rvi', 'volatility'] },
  'balance-of-power': { category: 'Oscillators', keywords: ['bop', 'buyers', 'sellers'] },
  'elder-ray': { category: 'Oscillators', keywords: ['bull power', 'bear power', 'elder'] },
  'ttm-squeeze': { category: 'Oscillators', keywords: ['squeeze', 'bollinger', 'keltner', 'momentum'] },
  momentum: { category: 'Oscillators', keywords: ['mom', 'mtm', 'rate'] },
  'accumulative-swing-index': { category: 'Oscillators', keywords: ['asi', 'wilder', 'swing'] },
  'rank-correlation-index': { category: 'Oscillators', keywords: ['rci', 'spearman'] },
  'majority-rule': { category: 'Oscillators', keywords: ['breadth', 'rule'] },
  'advance-decline': { category: 'Oscillators', keywords: ['adr', 'breadth'] },

  // Trend
  aroon: { category: 'Trend', keywords: ['aroon up', 'aroon down', 'trend'] },
  'average-directional-index': { category: 'Trend', keywords: ['adx', 'dmi', '+di', '-di', 'directional'] },
  'vortex-indicator': { category: 'Trend', keywords: ['vi+', 'vi-', 'vortex'] },
  'trend-strength-index': { category: 'Trend', keywords: ['trend', 'strength'] },
  'chop-zone': { category: 'Trend', keywords: ['chop', 'trend', 'sideways'] },

  // Volatility
  'average-true-range': { category: 'Volatility', keywords: ['atr', 'range', 'volatility', 'stop'], popularRank: 12 },
  'historical-volatility': { category: 'Volatility', keywords: ['hv', 'volatility', 'stddev'] },
  'volatility-ohlc': { category: 'Volatility', keywords: ['ohlc', 'garman', 'klass', 'volatility'] },
  'volatility-close-to-close': { category: 'Volatility', keywords: ['close', 'volatility'] },
  'volatility-zero-trend': { category: 'Volatility', keywords: ['parkinson', 'volatility'] },
  'chaikin-volatility': { category: 'Volatility', keywords: ['chaikin', 'volatility', 'hl'] },
  'mass-index': { category: 'Volatility', keywords: ['reversal', 'bulge', 'ema'] },
  'standard-deviation': { category: 'Volatility', keywords: ['stdev', 'stddev', 'dispersion'] },
  'standard-error': { category: 'Volatility', keywords: ['stderr', 'regression'] },
  'ulcer-index': { category: 'Volatility', keywords: ['ui', 'drawdown', 'risk'] },
  'choppiness-index': { category: 'Volatility', keywords: ['chop', 'consolidation', 'range'] },

  // Volume
  volume: { category: 'Volume', keywords: ['vol', 'bars', 'histogram'], popularRank: 8 },
  vpvr: { category: 'Volume', keywords: ['volume profile', 'visible range', 'poc', 'value area', 'histogram'], popularRank: 13 },
  'on-balance-volume': { category: 'Volume', keywords: ['obv', 'cumulative volume'] },
  'net-volume': { category: 'Volume', keywords: ['net vol', 'delta', 'up down volume'] },
  'accumulation-distribution': { category: 'Volume', keywords: ['adl', 'a/d', 'chaikin', 'volume'] },
  'chaikin-money-flow': { category: 'Volume', keywords: ['cmf', 'money flow', 'volume'] },
  'chaikin-oscillator': { category: 'Volume', keywords: ['chaikin', 'adl', 'volume'] },
  'ease-of-movement': { category: 'Volume', keywords: ['eom', 'emv', 'volume'] },
  'force-index': { category: 'Volume', keywords: ['efi', 'elder', 'volume'] },
  'klinger-oscillator': { category: 'Volume', keywords: ['kvo', 'klinger', 'volume'] },
  'money-flow-index': { category: 'Volume', keywords: ['mfi', 'volume weighted rsi'] },
  'negative-volume-index': { category: 'Volume', keywords: ['nvi', 'smart money'] },
  'positive-volume-index': { category: 'Volume', keywords: ['pvi', 'crowd'] },
  'price-volume-trend': { category: 'Volume', keywords: ['pvt', 'volume trend'] },
  'volume-oscillator': { category: 'Volume', keywords: ['vo', 'volume', 'oscillator'] },
  pvo: { category: 'Volume', keywords: ['percentage volume oscillator', 'volume'] },
  'volume-flow-indicator': { category: 'Volume', keywords: ['vfi', 'volume'] },
  'intraday-intensity': { category: 'Volume', keywords: ['ii', 'bostian', 'volume'] },

  // Overlays & Price
  vwap: { category: 'Overlays', keywords: ['volume weighted average price', 'intraday', 'bands'], popularRank: 10 },
  'ichimoku-cloud': { category: 'Overlays', keywords: ['tenkan', 'kijun', 'senkou', 'kumo', 'chikou', 'cloud'], popularRank: 14 },
  'parabolic-sar': { category: 'Overlays', keywords: ['psar', 'sar', 'trailing', 'stop and reverse'] },
  'pivot-points': { category: 'Overlays', keywords: ['pp', 'support', 'resistance', 's1', 'r1', 'camarilla', 'fibonacci'] },
  '52-week-high-low': { category: 'Overlays', keywords: ['52w', 'high', 'low', 'range'] },
  zigzag: { category: 'Overlays', keywords: ['zig zag', 'swing', 'pivots'] },
  'williams-fractal': { category: 'Overlays', keywords: ['fractal', 'bill williams', 'arrow'] },
  'median-price': { category: 'Overlays', keywords: ['hl2', 'hl/2', 'midpoint'] },
  'typical-price': { category: 'Overlays', keywords: ['hlc3', 'hlc/3', 'pivot'] },
  'average-price': { category: 'Overlays', keywords: ['ohlc4', 'ohlc/4'] },

  // Compare & Correlation
  'correlation-coefficient': { category: 'Compare & Correlation', keywords: ['corr', 'pearson', 'symbol'] },
  'correlation-log': { category: 'Compare & Correlation', keywords: ['corr', 'log returns', 'symbol'] },
  compare: { category: 'Compare & Correlation', keywords: ['overlay symbol', 'benchmark', 'relative'] },
};

export interface NativeCatalogEntry {
  type: string;
  title: string;
  category: Exclude<IndicatorCategory, 'All'>;
  keywords: string[];
  popularRank: number;
  overlay: boolean;
  supported: boolean;
  present: boolean;
  multiInstance: boolean;
}

export function inferCategory(type: string, title: string, overlay: boolean): Exclude<IndicatorCategory, 'All'> {
  const known = CATALOG_META[type];
  if (known) return known.category;

  const lower = `${type} ${title}`.toLowerCase();
  if (lower.includes('correlation') || lower.includes('compare')) return 'Compare & Correlation';
  if (lower.includes('moving average') || /\b(sma|ema|wma|rma|hma|vwma|lsma|zlema|vidya)\b/.test(lower)) {
    return 'Moving Averages';
  }
  if (lower.includes('band') || lower.includes('channel') || lower.includes('envelope') || lower.includes('stop')) {
    return 'Bands & Channels';
  }
  if (lower.includes('volume') || /\b(obv|vwap|vpvr|mfi|cmf|pvo|nvi|pvi)\b/.test(lower)) {
    return lower.includes('vwap') ? 'Overlays' : 'Volume';
  }
  if (lower.includes('volatility') || lower.includes('true range') || lower.includes('deviation') || lower.includes('ulcer')) {
    return 'Volatility';
  }
  if (lower.includes('aroon') || lower.includes('directional') || lower.includes('vortex') || lower.includes('trend')) {
    return 'Trend';
  }
  if (overlay) return 'Overlays';
  return 'Oscillators';
}

export function buildNativeCatalogEntry(
  info: { type: string; title: string; supported: boolean; present: boolean; multiInstance?: boolean },
  overlay: boolean,
): NativeCatalogEntry {
  const meta = CATALOG_META[info.type];
  const category = meta ? meta.category : inferCategory(info.type, info.title, overlay);
  const keywords = meta ? meta.keywords : [];
  return {
    type: info.type,
    title: info.title,
    category,
    keywords,
    popularRank: meta?.popularRank ?? 999,
    overlay,
    supported: info.supported,
    present: info.present,
    multiInstance: Boolean(info.multiInstance),
  };
}
