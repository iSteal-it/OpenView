import type { BrokerSymbolSpec } from './api';

export interface InstrumentSpec {
  symbol: string;
  cleanSymbol: string;
  assetClass: 'forex' | 'metal' | 'crypto' | 'index' | 'energy' | 'cfd';
  digits: number;
  point: number;
  pipSize: number;
  contractSize: number;
  tickSize: number;
  tickValueUsd: number | null;
  baseCurrency: string;
  quoteCurrency: string;
  marginCurrency: string;
  is7DayMarket: boolean;
  swapMode: number;
  swapLong: number;
  swapShort: number;
  swapRollover3Days: number;
  mt5SpreadPoints: number | null;
  accountToUsd: number;
  hasBrokerSpec: boolean;
}

const KNOWN_FIAT = new Set([
  'USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'NZD',
  'SGD', 'HKD', 'NOK', 'SEK', 'ZAR', 'MXN', 'TRY', 'CNH', 'PLN',
]);

const FALLBACK_USD_PER_UNIT: Record<string, number> = {
  USD: 1,
  EUR: 1.08,
  GBP: 1.29,
  AUD: 0.65,
  NZD: 0.60,
  CAD: 1 / 1.40,
  CHF: 1 / 0.88,
  JPY: 1 / 150,
  SGD: 1 / 1.34,
  HKD: 1 / 7.78,
  NOK: 1 / 10.9,
  SEK: 1 / 10.6,
  ZAR: 1 / 18.0,
  MXN: 1 / 20.0,
  TRY: 1 / 34.5,
  CNH: 1 / 7.25,
  PLN: 1 / 4.0,
};

const INDEX_SPECS: Record<string, { quote: string; digits: number; pipSize: number; contractSize: number }> = {
  US500: { quote: 'USD', digits: 2, pipSize: 1, contractSize: 1 },
  SPX500: { quote: 'USD', digits: 2, pipSize: 1, contractSize: 1 },
  US30: { quote: 'USD', digits: 2, pipSize: 1, contractSize: 1 },
  NAS100: { quote: 'USD', digits: 2, pipSize: 1, contractSize: 1 },
  USTEC: { quote: 'USD', digits: 2, pipSize: 1, contractSize: 1 },
  US2000: { quote: 'USD', digits: 2, pipSize: 1, contractSize: 1 },
  GER40: { quote: 'EUR', digits: 2, pipSize: 1, contractSize: 1 },
  DE40: { quote: 'EUR', digits: 2, pipSize: 1, contractSize: 1 },
  EU50: { quote: 'EUR', digits: 2, pipSize: 1, contractSize: 1 },
  FRA40: { quote: 'EUR', digits: 2, pipSize: 1, contractSize: 1 },
  UK100: { quote: 'GBP', digits: 2, pipSize: 1, contractSize: 1 },
  JP225: { quote: 'JPY', digits: 1, pipSize: 1, contractSize: 1 },
  AUS200: { quote: 'AUD', digits: 2, pipSize: 1, contractSize: 1 },
};

const ENERGY_SPECS: Record<string, { quote: string; digits: number; pipSize: number; contractSize: number }> = {
  XTIUSD: { quote: 'USD', digits: 2, pipSize: 0.01, contractSize: 100 },
  XBRUSD: { quote: 'USD', digits: 2, pipSize: 0.01, contractSize: 100 },
  USOIL: { quote: 'USD', digits: 2, pipSize: 0.01, contractSize: 100 },
  UKOIL: { quote: 'USD', digits: 2, pipSize: 0.01, contractSize: 100 },
};

const CRYPTO_BASES = ['BTC', 'ETH', 'LTC', 'XRP', 'BCH', 'SOL', 'ADA', 'DOGE', 'DOT', 'AVAX', 'BNB'];

const brokerSpecCache = new Map<string, BrokerSymbolSpec>();
let activeBrokerOffsetMs: number | null = null;

export function setActiveBrokerOffsetMs(offsetMs: number | null | undefined): void {
  if (typeof offsetMs === 'number' && Number.isFinite(offsetMs)) {
    activeBrokerOffsetMs = offsetMs;
  } else if (offsetMs === null) {
    activeBrokerOffsetMs = null;
  }
}

export function setBrokerSymbolSpec(spec: BrokerSymbolSpec | null | undefined): void {
  if (!spec || !spec.symbol) return;
  brokerSpecCache.set(spec.symbol.toUpperCase(), spec);
  brokerSpecCache.set(normalizeBrokerSymbol(spec.symbol), spec);
}

export function setBrokerSymbolSpecs(specs: Record<string, BrokerSymbolSpec> | null | undefined): void {
  if (!specs) return;
  for (const item of Object.values(specs)) {
    setBrokerSymbolSpec(item);
  }
}

export function clearBrokerSymbolSpecs(): void {
  brokerSpecCache.clear();
}

function stripProviderPrefix(symbol: string): string {
  return symbol.replace(/^rawcharting:/i, '').trim();
}

export function getBrokerSymbolSpec(symbol: string): BrokerSymbolSpec | null {
  const noPrefix = stripProviderPrefix(symbol);
  const upper = noPrefix.toUpperCase();
  return brokerSpecCache.get(upper) ?? brokerSpecCache.get(normalizeBrokerSymbol(noPrefix)) ?? null;
}

export function normalizeBrokerSymbol(symbol: string): string {
  const noPrefix = stripProviderPrefix(symbol);
  const stripped = noPrefix
    .replace(/\.[A-Z0-9]+$/i, '')
    .replace(/(?:_i|[#+])$/i, '');
  if (/^[A-Z0-9]{5,}(?:m|c)$/.test(stripped)) {
    return stripped.slice(0, -1).toUpperCase();
  }
  return stripped.toUpperCase();
}

function resolveHeuristicSpec(symbol: string, digitsHint?: number | null): InstrumentSpec {
  const cleanSymbol = normalizeBrokerSymbol(symbol);
  const hasHint = typeof digitsHint === 'number' && Number.isFinite(digitsHint) && digitsHint >= 0;

  if (cleanSymbol.startsWith('XAU')) {
    const quote = KNOWN_FIAT.has(cleanSymbol.slice(3, 6)) ? cleanSymbol.slice(3, 6) : 'USD';
    const digits = hasHint ? digitsHint! : 2;
    const point = Math.pow(10, -digits);
    return {
      symbol,
      cleanSymbol,
      assetClass: 'metal',
      digits,
      point,
      pipSize: 0.01,
      contractSize: 100,
      tickSize: point,
      tickValueUsd: null,
      baseCurrency: 'XAU',
      quoteCurrency: quote,
      marginCurrency: 'XAU',
      is7DayMarket: false,
      swapMode: 1,
      swapLong: -4.5,
      swapShort: -1.5,
      swapRollover3Days: 3,
      mt5SpreadPoints: null,
      accountToUsd: 1,
      hasBrokerSpec: false,
    };
  }

  if (cleanSymbol.startsWith('XAG')) {
    const quote = KNOWN_FIAT.has(cleanSymbol.slice(3, 6)) ? cleanSymbol.slice(3, 6) : 'USD';
    const digits = hasHint ? digitsHint! : 3;
    const point = Math.pow(10, -digits);
    return {
      symbol,
      cleanSymbol,
      assetClass: 'metal',
      digits,
      point,
      pipSize: 0.01,
      contractSize: 5000,
      tickSize: point,
      tickValueUsd: null,
      baseCurrency: 'XAG',
      quoteCurrency: quote,
      marginCurrency: 'XAG',
      is7DayMarket: false,
      swapMode: 1,
      swapLong: -4.5,
      swapShort: -1.5,
      swapRollover3Days: 3,
      mt5SpreadPoints: null,
      accountToUsd: 1,
      hasBrokerSpec: false,
    };
  }

  if (ENERGY_SPECS[cleanSymbol]) {
    const cfg = ENERGY_SPECS[cleanSymbol];
    const digits = hasHint ? digitsHint! : cfg.digits;
    const point = Math.pow(10, -digits);
    return {
      symbol,
      cleanSymbol,
      assetClass: 'energy',
      digits,
      point,
      pipSize: cfg.pipSize,
      contractSize: cfg.contractSize,
      tickSize: point,
      tickValueUsd: null,
      baseCurrency: cleanSymbol.slice(0, 3),
      quoteCurrency: cfg.quote,
      marginCurrency: cfg.quote,
      is7DayMarket: false,
      swapMode: 1,
      swapLong: -4.5,
      swapShort: -1.5,
      swapRollover3Days: 3,
      mt5SpreadPoints: null,
      accountToUsd: 1,
      hasBrokerSpec: false,
    };
  }

  if (INDEX_SPECS[cleanSymbol]) {
    const cfg = INDEX_SPECS[cleanSymbol];
    const digits = hasHint ? digitsHint! : cfg.digits;
    const point = Math.pow(10, -digits);
    return {
      symbol,
      cleanSymbol,
      assetClass: 'index',
      digits,
      point,
      pipSize: cfg.pipSize,
      contractSize: cfg.contractSize,
      tickSize: point,
      tickValueUsd: null,
      baseCurrency: cleanSymbol,
      quoteCurrency: cfg.quote,
      marginCurrency: cfg.quote,
      is7DayMarket: false,
      swapMode: 1,
      swapLong: -4.5,
      swapShort: -1.5,
      swapRollover3Days: 3,
      mt5SpreadPoints: null,
      accountToUsd: 1,
      hasBrokerSpec: false,
    };
  }

  const cryptoBase = CRYPTO_BASES.find((b) => cleanSymbol.startsWith(b));
  if (cryptoBase) {
    const rest = cleanSymbol.slice(cryptoBase.length, cryptoBase.length + 3);
    const quote = KNOWN_FIAT.has(rest) ? rest : 'USD';
    const digits = hasHint ? digitsHint! : (cryptoBase === 'BTC' || cryptoBase === 'ETH' ? 2 : 4);
    const point = Math.pow(10, -digits);
    return {
      symbol,
      cleanSymbol,
      assetClass: 'crypto',
      digits,
      point,
      pipSize: cryptoBase === 'BTC' || cryptoBase === 'ETH' ? 1 : point,
      contractSize: 1,
      tickSize: point,
      tickValueUsd: null,
      baseCurrency: cryptoBase,
      quoteCurrency: quote,
      marginCurrency: cryptoBase,
      is7DayMarket: true,
      swapMode: 5,
      swapLong: -20,
      swapShort: -20,
      swapRollover3Days: 5,
      mt5SpreadPoints: null,
      accountToUsd: 1,
      hasBrokerSpec: false,
    };
  }

  if (cleanSymbol.length >= 6) {
    const base = cleanSymbol.slice(0, 3);
    const quote = cleanSymbol.slice(3, 6);
    if (KNOWN_FIAT.has(base) && KNOWN_FIAT.has(quote)) {
      const defaultDigits = quote === 'JPY' ? 3 : 5;
      const digits = hasHint ? digitsHint! : defaultDigits;
      const point = Math.pow(10, -digits);
      return {
        symbol,
        cleanSymbol,
        assetClass: 'forex',
        digits,
        point,
        pipSize: quote === 'JPY' ? 0.01 : 0.0001,
        contractSize: 100000,
        tickSize: point,
        tickValueUsd: null,
        baseCurrency: base,
        quoteCurrency: quote,
        marginCurrency: base,
        is7DayMarket: false,
        swapMode: 1,
        swapLong: -4.5,
        swapShort: -1.5,
        swapRollover3Days: cleanSymbol === 'USDCAD' ? 4 : 3,
        mt5SpreadPoints: null,
        accountToUsd: 1,
        hasBrokerSpec: false,
      };
    }
  }

  const digits = hasHint ? digitsHint! : 2;
  const point = Math.pow(10, -digits);
  return {
    symbol,
    cleanSymbol,
    assetClass: 'cfd',
    digits,
    point,
    pipSize: digits >= 4 ? Math.pow(10, -(digits - 1)) : point,
    contractSize: 1,
    tickSize: point,
    tickValueUsd: null,
    baseCurrency: cleanSymbol,
    quoteCurrency: 'USD',
    marginCurrency: 'USD',
    is7DayMarket: false,
    swapMode: 1,
    swapLong: 0,
    swapShort: 0,
    swapRollover3Days: 3,
    mt5SpreadPoints: null,
    accountToUsd: 1,
    hasBrokerSpec: false,
  };
}

export function resolveInstrumentSpec(
  symbol: string,
  digitsHint?: number | null,
  explicitBrokerSpec?: BrokerSymbolSpec | null,
): InstrumentSpec {
  const base = resolveHeuristicSpec(symbol, digitsHint);
  const live = explicitBrokerSpec ?? getBrokerSymbolSpec(symbol);
  if (!live) return base;

  const digits = Number.isFinite(live.digits) && live.digits >= 0 ? live.digits : base.digits;
  const point = live.point > 0 ? live.point : Math.pow(10, -digits);
  const pathLower = (live.path || '').toLowerCase();
  const isCrypto = base.is7DayMarket || pathLower.includes('crypto');
  const contractSize = live.contract_size > 0 ? live.contract_size : base.contractSize;
  const quoteCurrency = (live.currency_profit || base.quoteCurrency).toUpperCase();
  const baseCurrency = (live.currency_base || base.baseCurrency).toUpperCase();
  const marginCurrency = (live.currency_margin || base.marginCurrency).toUpperCase();
  const pipSize =
    base.assetClass === 'forex'
      ? (quoteCurrency === 'JPY' ? 0.01 : 0.0001)
      : base.pipSize;

  return {
    ...base,
    digits,
    point,
    pipSize,
    contractSize,
    tickSize: live.tick_size > 0 ? live.tick_size : point,
    tickValueUsd: live.tick_value_usd > 0 ? live.tick_value_usd : null,
    baseCurrency,
    quoteCurrency,
    marginCurrency,
    is7DayMarket: isCrypto,
    swapMode: Number.isFinite(live.swap_mode) ? live.swap_mode : base.swapMode,
    swapLong: Number.isFinite(live.swap_long) ? live.swap_long : base.swapLong,
    swapShort: Number.isFinite(live.swap_short) ? live.swap_short : base.swapShort,
    swapRollover3Days:
      Number.isFinite(live.swap_rollover3days) && live.swap_rollover3days >= 0 && live.swap_rollover3days <= 6
        ? live.swap_rollover3days
        : base.swapRollover3Days,
    mt5SpreadPoints: Number.isFinite(live.spread) && live.spread >= 0 ? live.spread : null,
    accountToUsd: typeof live.account_to_usd === 'number' && live.account_to_usd > 0 ? live.account_to_usd : 1,
    hasBrokerSpec: true,
  };
}

export type QuoteRateLookup = (cleanPair: string) => number | null | undefined;

export function hasDynamicUsdRate(
  currency: string,
  spec: InstrumentSpec,
  currentPrice: number,
  lookupRate: QuoteRateLookup,
): boolean {
  const ccy = currency.toUpperCase();
  if (ccy === 'USD') return true;
  if (spec.baseCurrency === 'USD' && spec.quoteCurrency === ccy && currentPrice > 0) return true;
  if (spec.baseCurrency === ccy && spec.quoteCurrency === 'USD' && currentPrice > 0) return true;
  const direct = lookupRate(`${ccy}USD`);
  if (typeof direct === 'number' && direct > 0) return true;
  const inverse = lookupRate(`USD${ccy}`);
  if (typeof inverse === 'number' && inverse > 0) return true;
  return Object.prototype.hasOwnProperty.call(FALLBACK_USD_PER_UNIT, ccy);
}

/**
 * Convert 1 unit of `currency` into USD, honoring the current chart pair first when applicable.
 */
export function resolveCurrencyToUsd(
  currency: string,
  spec: InstrumentSpec,
  currentPrice: number,
  lookupRate: QuoteRateLookup,
): number {
  const ccy = currency.toUpperCase();
  if (ccy === 'USD') return 1;

  if (spec.baseCurrency === 'USD' && spec.quoteCurrency === ccy && currentPrice > 0) {
    return 1 / currentPrice;
  }
  if (spec.baseCurrency === ccy && spec.quoteCurrency === 'USD' && currentPrice > 0) {
    return currentPrice;
  }

  const direct = lookupRate(`${ccy}USD`);
  if (typeof direct === 'number' && direct > 0) return direct;

  const inverse = lookupRate(`USD${ccy}`);
  if (typeof inverse === 'number' && inverse > 0) return 1 / inverse;

  return FALLBACK_USD_PER_UNIT[ccy] ?? 1;
}

/**
 * Gross USD P&L (excluding commission and swap) for a position given entry and exit prices.
 * Example at 1.00 lot for a 10-pip move:
 *  - EURUSD: 0.0010 * 1 * 100,000 * 1 = $100.00 USD
 *  - USDJPY @ 150.00: 0.10 * 1 * 100,000 / 150.00 = $66.67 USD
 */
export function computeGrossPnlUsd(
  side: 'BUY' | 'SELL',
  lots: number,
  entryPrice: number,
  exitPrice: number,
  spec: InstrumentSpec,
  currentMarketPrice: number,
  lookupRate: QuoteRateLookup,
): number {
  const sign = side === 'BUY' ? 1 : -1;
  const priceDiff = (exitPrice - entryPrice) * sign;

  if (
    !hasDynamicUsdRate(spec.quoteCurrency, spec, currentMarketPrice, lookupRate) &&
    spec.tickValueUsd !== null &&
    spec.tickSize > 0
  ) {
    return (priceDiff / spec.tickSize) * lots * spec.tickValueUsd;
  }

  const quotePnl = priceDiff * lots * spec.contractSize;
  const quoteToUsd = resolveCurrencyToUsd(spec.quoteCurrency, spec, currentMarketPrice, lookupRate);
  return quotePnl * quoteToUsd;
}

/**
 * Compute USD swap per lot for 1 standard rollover night from MT5 `swap_mode` & `swap_long`/`swap_short`.
 */
export function computeBrokerSwapPerLotNightUsd(
  side: 'BUY' | 'SELL',
  openPrice: number,
  currentPrice: number,
  spec: InstrumentSpec,
  lookupRate: QuoteRateLookup,
): number {
  const raw = side === 'BUY' ? spec.swapLong : spec.swapShort;
  if (!Number.isFinite(raw) || raw === 0) return 0;

  const quoteToUsd = resolveCurrencyToUsd(spec.quoteCurrency, spec, currentPrice, lookupRate);
  const mode = spec.swapMode;

  // MT5 SYMBOL_SWAP_MODE_* enum:
  // 0=DISABLED, 1=POINTS, 2=CURRENCY_SYMBOL(base), 3=CURRENCY_MARGIN,
  // 4=CURRENCY_DEPOSIT, 5=INTEREST_CURRENT(%/yr), 6=INTEREST_OPEN(%/yr), 7/8=REOPEN
  switch (mode) {
    case 0:
      return 0;
    case 1:
    case 7:
    case 8: {
      if (
        !hasDynamicUsdRate(spec.quoteCurrency, spec, currentPrice, lookupRate) &&
        spec.tickValueUsd !== null &&
        spec.tickSize > 0
      ) {
        return raw * (spec.point / spec.tickSize) * spec.tickValueUsd;
      }
      return raw * spec.point * spec.contractSize * quoteToUsd;
    }
    case 2:
      return raw * resolveCurrencyToUsd(spec.baseCurrency, spec, currentPrice, lookupRate);
    case 3:
      return raw * resolveCurrencyToUsd(spec.marginCurrency, spec, currentPrice, lookupRate);
    case 4:
      return raw * spec.accountToUsd;
    case 5: {
      const px = currentPrice > 0 ? currentPrice : openPrice;
      return ((raw / 100) / 360) * spec.contractSize * px * quoteToUsd;
    }
    case 6: {
      const px = openPrice > 0 ? openPrice : currentPrice;
      return ((raw / 100) / 360) * spec.contractSize * px * quoteToUsd;
    }
    default:
      return raw * spec.point * spec.contractSize * quoteToUsd;
  }
}

/**
 * Initial required margin in USD for opening `lots` at `entryPrice` and `leverage`.
 */
export function computeRequiredMarginUsd(
  lots: number,
  entryPrice: number,
  leverage: number,
  spec: InstrumentSpec,
  lookupRate: QuoteRateLookup,
): number {
  const safeLeverage = Math.max(1, leverage);
  if (spec.assetClass === 'forex' || spec.assetClass === 'metal' || spec.assetClass === 'crypto') {
    const baseToUsd = resolveCurrencyToUsd(spec.baseCurrency, spec, entryPrice, lookupRate);
    const notionalUsd =
      spec.assetClass === 'metal' || spec.assetClass === 'crypto'
        ? lots * spec.contractSize * entryPrice * resolveCurrencyToUsd(spec.quoteCurrency, spec, entryPrice, lookupRate)
        : lots * spec.contractSize * baseToUsd;
    return notionalUsd / safeLeverage;
  }
  const quoteToUsd = resolveCurrencyToUsd(spec.quoteCurrency, spec, entryPrice, lookupRate);
  return (lots * spec.contractSize * entryPrice * quoteToUsd) / safeLeverage;
}

/**
 * Return MT5 NY 17:00 rollover server UTC offset (UTC+2 winter / UTC+3 US DST -> NY 17:00 = 00:00 server time).
 */
export function expectedNy17OffsetMs(utcMs: number = Date.now()): number {
  const dt = new Date(utcMs);
  const year = dt.getUTCFullYear();
  const mar1 = Date.UTC(year, 2, 1, 0, 0, 0);
  const mar1Day = new Date(mar1).getUTCDay();
  const dstStart = Date.UTC(year, 2, 1 + ((6 - mar1Day + 7) % 7) + 7, 7, 0, 0);

  const nov1 = Date.UTC(year, 10, 1, 0, 0, 0);
  const nov1Day = new Date(nov1).getUTCDay();
  const dstEnd = Date.UTC(year, 10, 1 + ((6 - nov1Day + 7) % 7), 6, 0, 0);

  return (utcMs >= dstStart && utcMs < dstEnd ? 3 : 2) * 3_600_000;
}

export function serverRolloverDayIndex(utcMs: number): number {
  const nowNy17 = expectedNy17OffsetMs(Date.now());
  const offset =
    activeBrokerOffsetMs !== null && activeBrokerOffsetMs !== nowNy17
      ? activeBrokerOffsetMs
      : expectedNy17OffsetMs(utcMs);
  return Math.floor((utcMs + offset) / 86_400_000);
}

/**
 * Rollover multiplier for crossing into `serverDay` (00:00 MT5 server = 17:00 NY).
 * Triple swap lands when crossing out of `rollover3Days` (e.g., Wed rollover -> Thu 00:00 server time).
 * Saturday/Sunday nights have 0x for 5-day FX/CFD markets, 1x for crypto.
 */
export function swapMultiplierForServerDay(
  serverDay: number,
  is7DayMarket: boolean,
  rollover3Days = 3,
): number {
  if (is7DayMarket) return 1;
  const dow = new Date(serverDay * 86_400_000).getUTCDay(); // 0=Sun..6=Sat
  const tripleServerDow = (Math.max(0, Math.min(6, Math.round(rollover3Days))) + 1) % 7;
  if (dow === 0 || dow === 1) return 0; // Weekend nights (Sat/Sun rollover)
  if (dow === tripleServerDow) return 3;
  return 1;
}

export function weekdayShortName(dow: number): string {
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][((dow % 7) + 7) % 7] ?? 'Wed';
}

export function roundToDigits(price: number, digits: number): number {
  const d = Math.max(0, Math.min(8, Math.round(digits)));
  return Number(price.toFixed(d));
}

export function roundCents(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function formatPrice(price: number | null | undefined, digits: number): string {
  if (typeof price !== 'number' || !Number.isFinite(price)) return '--';
  const d = Math.max(0, Math.min(8, Math.round(digits)));
  return price.toFixed(d);
}

export function formatUsdSigned(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  const rounded = roundCents(value);
  const absStr = Math.abs(rounded).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (rounded > 0) return `+$${absStr}`;
  if (rounded < 0) return `-$${absStr}`;
  return `$${absStr}`;
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return '$0.00';
  const rounded = roundCents(value);
  const absStr = Math.abs(rounded).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return rounded < 0 ? `-$${absStr}` : `$${absStr}`;
}
