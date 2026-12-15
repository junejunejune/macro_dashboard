// 재테크 매크로 대시보드 데이터 수집 스크립트
// 실행: node scripts/fetch-data.mjs   → data/*.csv, data/meta.json 갱신
// 출처: FRED(세인트루이스 연준), 한국은행 ECOS, 미 재무부 Fiscal Data, Yahoo Finance(금 선물)
//
// 환경변수
//   ECOS_API_KEY  한국은행 ECOS 인증키. 없으면 'sample' 키(호출당 10행)를 써서 느립니다.
//
// 한 데이터 묶음이 실패해도 나머지는 계속 갱신하고, 실패한 파일은 이전 값을 그대로 둡니다.
import { writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

const START = '2015-01-01';
const OUT = new URL('../data/', import.meta.url);
mkdirSync(OUT, { recursive: true });
const ECOS_KEY = process.env.ECOS_API_KEY || 'sample';
const ECOS_PAGE = ECOS_KEY === 'sample' ? 10 : 1000;

// curl 사용: Node fetch가 일부 서버(FRED)에서 멈추는 경우가 있어 curl로 받습니다.
const get = async (url, type = 'text', tries = 3) => {
  for (let i = 0; i < tries; i++) {
    try {
      const ua = url.includes('yahoo') ? ['-A', 'Mozilla/5.0'] : [];
      const { stdout } = await run('curl', ['-sfL', '-m', '60', ...ua, url], { maxBuffer: 1 << 28 });
      return type === 'json' ? JSON.parse(stdout) : stdout;
    } catch (e) {
      if (i === tries - 1) throw new Error(`요청 실패: ${url.replace(ECOS_KEY, '***')}`);
      await new Promise((s) => setTimeout(s, 2000 * (i + 1)));
    }
  }
};
const csv = (rows, cols) => [cols.join(','), ...rows.map((r) => cols.map((c) => r[c] ?? '').join(','))].join('\n') + '\n';
const save = (name, rows, cols, min = 10) => {
  if (rows.length < min) throw new Error(`${name}: 행이 ${rows.length}개뿐이라 저장하지 않음`);
  writeFileSync(new URL(name, OUT), csv(rows, cols));
  console.log(`✓ ${name}: ${rows.length}행, 마지막 ${JSON.stringify(rows.at(-1))}`);
};
const ym = (d) => d.slice(0, 7);
const round = (v, n = 3) => (v == null || Number.isNaN(v) ? null : +v.toFixed(n));
const months = (...maps) => [...new Set(maps.flatMap((m) => [...m.keys()]))].sort();
const monthEnd = (m) => { const o = new Map(); for (const [d, v] of m) o.set(ym(d), v); return o; };
const monthAvg = (m) => { const s = new Map(); for (const [d, v] of m) { const k = ym(d); const a = s.get(k) || [0, 0]; s.set(k, [a[0] + v, a[1] + 1]); } return new Map([...s].map(([k, [t, n]]) => [k, t / n])); };

// ---------- FRED ----------
async function fred(id, from = START) {
  const t = await get(`https://fred.stlouisfed.org/graph/fredgraph.csv?id=${id}&cosd=${from}`);
  const m = new Map();
  for (const line of t.trim().split('\n').slice(1)) {
    const [d, v] = line.split(',');
    if (v && v !== '.') m.set(d, +v);
  }
  if (!m.size) throw new Error(`FRED ${id}: 값 없음`);
  return m;
}

// ---------- ECOS ----------
async function ecos(stat, item, cycle = 'M', from = '201501', to = '203012') {
  const out = new Map();
  const url = (s) => `https://ecos.bok.or.kr/api/StatisticSearch/${ECOS_KEY}/json/kr/${s}/${s + ECOS_PAGE - 1}/${stat}/${cycle}/${from}/${to}/${item}`;
  const add = (j) => {
    if (j.RESULT && j.RESULT.CODE !== 'INFO-000') throw new Error(`ECOS ${stat}/${item}: ${j.RESULT.MESSAGE}`);
    (j.StatisticSearch?.row || []).forEach((r) => out.set(r.TIME, +r.DATA_VALUE));
  };
  const first = await get(url(1), 'json');
  add(first);
  const total = first.StatisticSearch?.list_total_count ?? 0;
  for (let s = 1 + ECOS_PAGE; s <= total; s += ECOS_PAGE) add(await get(url(s), 'json'));
  if (!out.size) throw new Error(`ECOS ${stat}/${item}: 값 없음`);
  return new Map([...out].map(([t, v]) => [`${t.slice(0, 4)}-${t.slice(4, 6)}`, v]));
}

// ---------- 미 재무부 Fiscal Data ----------
const FD = 'https://api.fiscaldata.treasury.gov/services/api/fiscal_service';
async function fd(path, params) {
  let page = 1, rows = [];
  for (;;) {
    const j = await get(`${FD}${path}?${params}&page%5Bsize%5D=10000&page%5Bnumber%5D=${page}`, 'json');
    rows = rows.concat(j.data);
    if (page >= (j.meta?.['total-pages'] ?? 1)) break;
    page++;
  }
  return rows;
}

// ---------- 엑셀(xlsx) 첫 시트 읽기: unzip 사용(macOS·GitHub 러너 기본 포함) ----------
async function xlsxRows(url) {
  const { mkdtempSync, writeFileSync: wf, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(tmpdir() + '/xl-');
  try {
    await run('curl', ['-sfL', '-m', '60', '-A', 'Mozilla/5.0', '-o', dir + '/f.xlsx', url]);
    const rd = async (p) => (await run('unzip', ['-p', dir + '/f.xlsx', p], { maxBuffer: 1 << 26 })).stdout;
    const ssXml = await rd('xl/sharedStrings.xml').catch(() => '');
    const ss = (ssXml.match(/<si>[\s\S]*?<\/si>/g) || []).map((x) => x.replace(/<[^>]+>/g, ''));
    const sh = await rd('xl/worksheets/sheet1.xml');
    return [...sh.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((m) => [...m[1].matchAll(/<c r="[A-Z]+\d+"([^>]*?)(?:\/>|>(?:<f>[^<]*<\/f>)?(?:<v>([^<]*)<\/v>)?[\s\S]*?<\/c>)/g)].map((c) => (/t="s"/.test(c[1]) ? ss[+c[2]] : c[2] ?? '')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---------- Yahoo (지수·종목·금 선물) ----------
// 일별 종가. 날짜는 거래소 현지 날짜(뉴욕)로 맞춤
async function yahooDaily(sym, from = START) {
  const j = await get(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=${Date.parse(from) / 1000}&period2=${Math.floor(Date.now() / 1000)}&interval=1d`, 'json');
  const r = j.chart.result[0];
  const off = (r.meta.gmtoffset || 0) * 1000;
  const m = new Map();
  r.timestamp.forEach((t, i) => { const c = r.indicators.quote[0].close[i]; if (c != null) m.set(new Date(t * 1000 + off).toISOString().slice(0, 10), c); });
  if (!m.size) throw new Error(`Yahoo ${sym}: 값 없음`);
  return m;
}
const yahooMonthlyAvg = async (sym) => monthAvg(await yahooDaily(sym));

// ---------- 데이터 묶음 ----------
const jobs = {
  // 원/달러(월평균) + 금(달러/온스, 월평균)
  async krw_value() {
    const [usdkrwD, gold] = await Promise.all([fred('DEXKOUS'), yahooMonthlyAvg('GC=F')]);
    const usdkrw = monthAvg(usdkrwD);
    save('krw_value.csv', months(usdkrw, gold).filter((k) => usdkrw.has(k) && gold.has(k)).map((k) => ({
      month: k, usdkrw: round(usdkrw.get(k), 2), gold_usd_oz: round(gold.get(k), 1),
    })), ['month', 'usdkrw', 'gold_usd_oz']);
  },

  // 한국 M2(평잔, 계절조정, 십억원) + 미국 M2(계절조정, 십억달러)
  async money_supply() {
    const [krM2, usM2] = await Promise.all([ecos('161Y005', 'BBHS00'), fred('M2SL').then(monthEnd)]);
    save('money_supply.csv', months(krM2, usM2).map((k) => ({ month: k, kr_m2_bil_krw: round(krM2.get(k), 1), us_m2_bil_usd: round(usM2.get(k), 1) })),
      ['month', 'kr_m2_bil_krw', 'us_m2_bil_usd']);
  },

  // 한국 금리(월평균, 연%)
  async kr_rates() {
    const items = {
      base: ['722Y001', '0101000'], // 한국은행 기준금리
      ktb3y: ['721Y001', '5020000'], // 국고채 3년
      ktb10y: ['721Y001', '5050000'], // 국고채 10년
      ktb30y: ['721Y001', '5070000'], // 국고채 30년
      kdb1y: ['721Y001', '6050000'], // 산금채 1년 (은행채 대용)
      corp_aa: ['721Y001', '7020000'], // 회사채 3년 AA-
      cd91: ['721Y001', '2010000'], // CD 91일
      mortgage: ['121Y006', 'BECBLA0302'], // 예금은행 주택담보대출 금리(신규취급액)
      ktb5y: ['721Y001', '5040000'], // 국고채 5년 (고정형 주담대 금리의 기준 대용)
      fix_mort: ['121Y006', 'BECBLA030201'], // 고정형 주택담보대출 금리(신규취급액)
      var_mort: ['121Y006', 'BECBLA030202'], // 변동형 주택담보대출 금리(신규취급액)
      fix_share: ['121Y010', 'LN10000'], // 신규 주택담보대출 중 고정금리 비중(%)
    };
    const kr = {};
    for (const [k, [s, i]] of Object.entries(items)) kr[k] = await ecos(s, i);
    save('kr_rates.csv', months(...Object.values(kr)).map((m) => ({ month: m, ...Object.fromEntries(Object.entries(kr).map(([k, v]) => [k, v.get(m)])) })),
      ['month', ...Object.keys(items)]);
  },

  // 미국 금리(일별, 2019~, 연%)
  async us_rates() {
    const ids = { fed_upper: 'DFEDTARU', fed_lower: 'DFEDTARL', effr: 'DFF', t3m: 'DGS3MO', t1y: 'DGS1', t2y: 'DGS2', t5y: 'DGS5', t10y: 'DGS10', t20y: 'DGS20', t30y: 'DGS30' };
    const us = {};
    for (const [k, id] of Object.entries(ids)) us[k] = await fred(id, '2019-01-01');
    const days = [...us.t10y.keys()].sort(); // 국채 거래일 기준
    save('us_rates.csv', days.map((d) => ({ date: d, ...Object.fromEntries(Object.keys(ids).map((k) => [k, us[k].get(d) ?? null])) })), ['date', ...Object.keys(ids)]);
  },

  // 미국 물가·고용(월별). 전년비 계산을 위해 2014년부터 받음
  async us_macro() {
    const ids = {
      cpi: 'CPIAUCSL', // 소비자물가지수(CPI), 계절조정
      core_cpi: 'CPILFESL', // 근원 CPI(식품·에너지 제외)
      pce: 'PCEPI', // PCE 물가지수
      core_pce: 'PCEPILFE', // 근원 PCE (연준 2% 목표의 기준)
      payems: 'PAYEMS', // 비농업 고용자 수(천 명)
      unrate: 'UNRATE', // 실업률(%)
      ahe: 'CES0500000003', // 민간 평균 시간당 임금(달러)
      med: 'CPIMEDSL', // 의료비 CPI(병원·진료비·의약품·건강보험)
    };
    const m = {};
    for (const [k, id] of Object.entries(ids)) m[k] = monthEnd(await fred(id, '2014-01-01'));
    save('us_macro.csv', months(...Object.values(m)).map((mo) => ({ month: mo, ...Object.fromEntries(Object.keys(ids).map((k) => [k, m[k].get(mo) ?? null])) })),
      ['month', ...Object.keys(ids)]);
  },

  // 미국 신규 실업수당 청구(주간, 2019~, 명)
  async us_claims() {
    const c = await fred('ICSA', '2019-01-01');
    save('us_claims.csv', [...c].sort((a, b) => a[0].localeCompare(b[0])).map(([date, v]) => ({ date, claims: v })), ['date', 'claims']);
  },

  // 미국 증시·금(일별 종가, 2019~). 지수는 포인트, 종목은 달러(액면분할 반영), 금은 달러/온스
  async markets() {
    const syms = { dji: '^DJI', ixic: '^IXIC', gold: 'GC=F', aapl: 'AAPL', msft: 'MSFT', googl: 'GOOGL', amzn: 'AMZN', meta: 'META', nvda: 'NVDA', tsla: 'TSLA',
      // AI 성장 기업(기회 신호 탭)
      avgo: 'AVGO', amd: 'AMD', pltr: 'PLTR', orcl: 'ORCL', crm: 'CRM', now: 'NOW', crwd: 'CRWD', anet: 'ANET' };
    const data = {};
    for (const [k, sym] of Object.entries(syms)) data[k] = await yahooDaily(sym, '2019-01-01');
    const days = [...data.ixic.keys()].sort(); // 나스닥 거래일 기준
    save('markets.csv', days.map((d) => ({ date: d, ...Object.fromEntries(Object.keys(syms).map((k) => [k, round(data[k].get(d), 2)])) })), ['date', ...Object.keys(syms)]);
  },

  // 미국 정부 주요 지출(분기, 연율, 조 달러): 국방비, 이자, 메디케어, 메디케이드, 사회보장
  async fiscal() {
    const q = (d) => `${d.slice(0, 4)}-${String(Math.floor((+d.slice(5, 7) - 1) / 3) * 3 + 1).padStart(2, '0')}`; // 분기 첫 달
    const quarterly = { defense: 'FDEFX', interest: 'A091RC1Q027SBEA' }; // 분기 자료
    const monthly = { medicare: 'W824RC1', medicaid: 'W729RC1', socsec: 'W823RC1' }; // 월 자료 → 분기 평균(3개월 다 있을 때만)
    const d = {};
    for (const [k, id] of Object.entries(quarterly)) d[k] = new Map([...(await fred(id, '2010-01-01'))].map(([dt, v]) => [dt.slice(0, 7), v]));
    for (const [k, id] of Object.entries(monthly)) {
      const m = await fred(id, '2010-01-01'); const s2 = new Map();
      for (const [dt, v] of m) { const k2 = q(dt); const a = s2.get(k2) || [0, 0]; s2.set(k2, [a[0] + v, a[1] + 1]); }
      d[k] = new Map([...s2].filter(([, [, n]]) => n === 3).map(([k2, [t, n]]) => [k2, t / n]));
    }
    const keys = [...d.defense.keys()].sort();
    save('fiscal.csv', keys.map((k) => ({ quarter: k, ...Object.fromEntries(Object.keys(d).map((x) => [x, d[x].has(k) ? round(d[x].get(k) / 1000, 3) : null])) })),
      ['quarter', 'defense', 'interest', 'medicare', 'medicaid', 'socsec']);
  },

  // 인구(연간, 1960~, 세계은행): 합계출산율, 연령대별 인구 비중(%) — 한국·미국
  async demog() {
    const ids = {
      tfr_kr: 'SPDYNTFRTINKOR', tfr_us: 'SPDYNTFRTINUSA',
      young_kr: 'SPPOP0014TOZSKOR', young_us: 'SPPOP0014TOZSUSA',
      work_kr: 'SPPOP1564TOZSKOR', work_us: 'SPPOP1564TOZSUSA',
      old_kr: 'SPPOP65UPTOZSKOR', old_us: 'SPPOP65UPTOZSUSA',
    };
    const d = {};
    for (const [k, id] of Object.entries(ids)) d[k] = new Map([...(await fred(id, '1960-01-01'))].map(([dt, v]) => [dt.slice(0, 4), v]));
    const years = [...new Set(Object.values(d).flatMap((m) => [...m.keys()]))].sort();
    save('demog.csv', years.map((y) => ({ year: y, ...Object.fromEntries(Object.keys(ids).map((k) => [k, d[k].has(y) ? round(d[k].get(y), 3) : null])) })), ['year', ...Object.keys(ids)]);
  },

  // SCHD(미국 배당 성장 ETF): 일별 가격, 배당 재투자 가격(총수익), 분기 배당금. 2024년 10월 3:1 분할 반영
  async schd() {
    const j = await get(`https://query1.finance.yahoo.com/v8/finance/chart/SCHD?period1=${Date.parse('2019-01-01') / 1000}&period2=${Math.floor(Date.now() / 1000)}&interval=1d&events=div%7Csplit`, 'json');
    const r = j.chart.result[0], off = (r.meta.gmtoffset || 0) * 1000;
    const q = r.indicators.quote[0].close, a = r.indicators.adjclose?.[0]?.adjclose || [];
    const day = (t) => new Date(t * 1000 + off).toISOString().slice(0, 10);
    const px = r.timestamp.map((t, i) => ({ date: day(t), price: round(q[i], 3), tr: round(a[i], 3) })).filter((x) => x.price != null);
    save('schd.csv', px, ['date', 'price', 'tr']);
    const divs = Object.values(r.events?.dividends || {}).sort((x, y) => x.date - y.date).map((d) => ({ date: day(d.date), amount: round(d.amount, 4) }));
    save('schd_div.csv', divs, ['date', 'amount']);
  },

  // 중국 인민은행 금 보유량(월말, 만 온스 → 톤). 2025년 중반까지는 IMF(DBnomics), 그 뒤는 중국 외환관리국(SAFE) 엑셀
  async china_gold() {
    const OZ_T = 31.1035 / 1e6; // 1온스 = 31.1035g → 톤
    const m = new Map(); // 'YYYY-MM' → 만 온스
    const imf = await get('https://api.db.nomics.world/v22/series/IMF/IFS/M.CN.RAFAGOLDV_OZT?observations=1', 'json');
    const d = imf.series.docs[0];
    d.period.forEach((p, i) => { const v = d.value[i]; if (v !== 'NA' && v != null && p >= '2015-01') m.set(p, +v * 100); }); // 백만 온스 → 만 온스
    // SAFE: 올해·작년 "官方储备资产（YYYY年）" 페이지의 마지막 xlsx
    const idx = await get('https://www.safe.gov.cn/safe/whcb/index.html');
    const y = new Date().getUTCFullYear();
    for (const yr of [y - 1, y]) {
      const link = idx.match(new RegExp(`href="([^"]+)"[^>]*title="官方储备资产（${yr}年）"`));
      if (!link) continue;
      const page = await get('https://www.safe.gov.cn' + link[1]);
      const xs = [...page.matchAll(/href="([^"]+\.xlsx)"/g)].map((x) => x[1]);
      if (!xs.length) continue;
      const rows = await xlsxRows('https://www.safe.gov.cn' + xs[xs.length - 1]);
      const head = rows.find((r) => r.some((c) => /^\s*\d{4}\.\d{2}\s*$/.test(c)));
      const oz = rows.find((r) => r.some((c) => /万盎司/.test(c)));
      if (!head || !oz) continue;
      head.forEach((c, i) => { const mm = c.trim().match(/^(\d{4})\.(\d{2})$/); const v = (oz[i] || '').match(/([\d.]+)\s*万盎司/); if (mm && v) m.set(`${mm[1]}-${mm[2]}`, +v[1]); });
    }
    const keys = [...m.keys()].sort();
    save('china_gold.csv', keys.map((k, i) => ({ month: k, oz_10k: m.get(k), tonnes: round(m.get(k) * 1e4 * OZ_T, 1), chg_t: i ? round((m.get(k) - m.get(keys[i - 1])) * 1e4 * OZ_T, 1) : null })), ['month', 'oz_10k', 'tonnes', 'chg_t']);
  },

  // 세계 중앙은행 금 순매입(분기, 톤): 세계금협회(WGC) Gold Demand Trends 공개 페이지.
  // 각 보고서 표의 "1년 전 같은 분기(수정치)"와 "이번 분기"를 모으고, 늦게 나온 보고서 값을 우선.
  // 4분기는 연간 합계(수정치) − 1~3분기로 계산. 본문의 "Qn's revised estimate of Nt"도 반영.
  // data/wgc_cb_manual.csv(quarter,tonnes)가 있으면 그 값으로 덮어씀(손으로 고칠 때).
  async wgc_cb() {
    const clean = (raw) => raw.replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ').replace(/&#x27;|&#39;|&rsquo;|&lsquo;|[’‘ʼ`´]/g, "'").replace(/\s+/g, ' ');
    const q = {}, qr = {}, a = {}, ar = {};
    const put = (o, r, k, v, rank) => { if (!r[k] || r[k] <= rank) { o[k] = v; r[k] = rank; } };
    const num = (x) => +x.replace(/,/g, '');
    const now = new Date();
    for (let y = 2020; y <= now.getUTCFullYear(); y++) {
      for (let n = 1; n <= 4; n++) {
        const slug = n === 4 ? `gold-demand-trends-full-year-${y}` : `gold-demand-trends-q${n}-${y}`;
        let raw;
        try { raw = await get(`https://www.gold.org/goldhub/research/gold-demand-trends/${slug}/central-banks`); } catch { continue; } // 아직 안 나온 분기
        const t = clean(raw), rank = y * 10 + n;
        const m1 = t.match(/Tonnes\s+Q([1-4])'\s?(\d{2})\s+Q([1-4])'\s?(\d{2})[^0-9]*?Central [Bb]anks?\s*(?:&|and)\s*[Oo]thers?(?: [Ii]nstitutions)?\s+(-?[\d,.]+)\s+(-?[\d,.]+)/);
        if (m1) { put(q, qr, `20${m1[2]}-Q${m1[1]}`, num(m1[5]), rank); put(q, qr, `20${m1[4]}-Q${m1[3]}`, num(m1[6]), rank); }
        const m2 = t.match(/Tonnes\s+(20\d\d)\s+(20\d\d)[^0-9]*?Central [Bb]anks?\s*(?:&|and)\s*[Oo]thers?(?: [Ii]nstitutions)?\s+(-?[\d,.]+)\s+(-?[\d,.]+)/);
        if (m2) { put(a, ar, m2[1], num(m2[3]), rank); put(a, ar, m2[2], num(m2[4]), rank); }
        for (const r of t.matchAll(/Q([1-4])'s revised estimate of (-?[\d,.]+)\s?t/g)) put(q, qr, `${y}-Q${r[1]}`, num(r[2]), rank + 0.5);
      }
    }
    for (const [yr, tot] of Object.entries(a)) {
      const k = [1, 2, 3].map((n) => q[`${yr}-Q${n}`]);
      if (k.every((v) => v !== undefined)) put(q, qr, `${yr}-Q4`, round(tot - k[0] - k[1] - k[2], 1), ar[yr] + 0.1);
    }
    try { // 손으로 고친 값
      const man = readFileSync(new URL('wgc_cb_manual.csv', OUT), 'utf8').trim().split('\n').slice(1);
      for (const l of man) { const [k, v] = l.split(','); if (/^\d{4}-Q[1-4]$/.test(k) && v !== '') q[k] = +v; }
    } catch { /* 없으면 그대로 */ }
    const keys = Object.keys(q).filter((k) => k >= '2020-Q1').sort();
    save('wgc_cb.csv', keys.map((k) => ({ quarter: k, month: `${k.slice(0, 4)}-${String((+k.slice(6) - 1) * 3 + 1).padStart(2, '0')}`, tonnes: q[k] })), ['quarter', 'month', 'tonnes'], 8);
  },

  // 10년물 금리 분해(연준 Kim-Wright 모형, 일별): 모형 10년 금리 = 앞으로 10년 단기 금리 예상 평균 + 기간 프리미엄
  async termprem() {
    const fit = await fred('THREEFY10', '2015-01-01'), tp = await fred('THREEFYTP10', '2015-01-01');
    const days = [...fit.keys()].filter((d) => tp.has(d)).sort();
    save('termprem.csv', days.map((d) => ({ date: d, y10: round(fit.get(d), 3), expected: round(fit.get(d) - tp.get(d), 3), tp: round(tp.get(d), 3) })), ['date', 'y10', 'expected', 'tp']);
  },

  // 유가·달러·위험 지표(일별, 2019~)
  async risk() {
    const ids = {
      wti: 'DCOILWTICO', // WTI 원유(달러/배럴)
      brent: 'DCOILBRENTEU', // 브렌트 원유(달러/배럴)
      dxy: 'DTWEXBGS', // 연준 달러 인덱스(광의, 2006년 1월=100)
      real10: 'DFII10', // 10년 물가연동국채(TIPS) 실질금리(%)
      bei10: 'T10YIE', // 10년 기대인플레이션(손익분기 인플레이션, %)
      hy: 'BAMLH0A0HYM2', // 하이일드 회사채 스프레드(%p, FRED 제공 기간이 최근 3년뿐)
      vix: 'VIXCLS', // VIX 변동성 지수
    };
    const d = {};
    for (const [k, id] of Object.entries(ids)) d[k] = await fred(id, '2019-01-01');
    const days = [...new Set(Object.values(d).flatMap((m) => [...m.keys()]))].sort();
    save('risk.csv', days.map((day) => ({ date: day, ...Object.fromEntries(Object.keys(ids).map((k) => [k, d[k].get(day) ?? null])) })), ['date', ...Object.keys(ids)]);
  },

  // 기회 신호(주간, 2007~): 금융환경지수, 10년−3개월 금리차, 연준 순유동성, S&P 500
  // 날짜는 NFCI 발표 기준일(금요일). 다른 지표는 그날까지의 마지막 값
  async opp_weekly() {
    const ids = {
      nfci: 'NFCI', // 시카고 연은 금융환경지수(0 = 평균, +면 긴축·스트레스)
      t10y3m: 'T10Y3M', // 10년 − 3개월 국채 금리차(%p), 음수 = 역전
      walcl: 'WALCL', // 연준 총자산(백만 달러, 수요일)
      rrp: 'RRPONTSYD', // 역레포 잔액(십억 달러)
      tga: 'WTREGEN', // 재무부 일반계정 잔고(백만 달러, 수요일)
      sp500: 'SP500', // S&P 500(최근 10년만 제공)
    };
    const d = {};
    for (const [k, id] of Object.entries(ids)) d[k] = [...(await fred(id, '2007-01-01'))].sort((a, b) => a[0].localeCompare(b[0]));
    const asof = (arr, day) => { let v = null; for (const [t, x] of arr) { if (t > day) break; v = x; } return v; };
    const days = d.nfci.map(([t]) => t);
    const unit = { walcl: 1e-6, rrp: 1e-3, tga: 1e-6 }; // → 조 달러
    save('opp_weekly.csv', days.map((day) => {
      const o = { date: day };
      for (const k of Object.keys(ids)) { const v = k === 'nfci' ? d.nfci.find(([t]) => t === day)[1] : asof(d[k], day); o[k] = v == null ? null : round(v * (unit[k] || 1), k === 'sp500' ? 2 : 3); }
      o.liq = o.walcl != null && o.rrp != null && o.tga != null ? round(o.walcl - o.rrp - o.tga, 3) : null;
      return o;
    }), ['date', ...Object.keys(ids), 'liq']);
  },

  // 기회 신호(월별, 1990~): 삼(Sahm) 침체 지표, 버핏 지표(비금융 기업 주식 시가총액 ÷ GDP, 분기)
  async opp_macro() {
    const sahm = await fred('SAHMREALTIME', '1990-01-01');
    const cap = await fred('NCBEILQ027S', '1990-01-01'); // 백만 달러, 분기 말 잔액(날짜는 분기 첫날)
    const gdp = await fred('GDP', '1990-01-01'); // 십억 달러, 연율
    const ms = months(new Map([...sahm].map(([t, v]) => [ym(t), v])), new Map([...cap].map(([t, v]) => [ym(t), v])));
    save('opp_macro.csv', ms.map((m) => {
      const c = cap.get(m + '-01'), g = gdp.get(m + '-01');
      return { month: m, sahm: sahm.get(m + '-01') ?? null, mktcap: c != null ? round(c / 1e6, 2) : null, gdp: g != null ? round(g / 1e3, 2) : null, buffett: c != null && g != null ? round(c / 1e3 / g * 100, 1) : null };
    }), ['month', 'sahm', 'mktcap', 'gdp', 'buffett']);
  },

  // 관심 기업 재무(미 SEC 공시 XBRL): 현금·부채·잉여현금흐름(최근 12개월)·매출총이익률·시가총액
  // 금액은 십억 달러. 회사마다 쓰는 계정 이름이 달라 후보를 차례로 찾습니다.
  // SEC는 User-Agent에 연락처를 권장합니다. 저장소 Secret SEC_USER_AGENT에 "이름 이메일"을 넣으면 그 값을 씁니다.
  async firms() {
    const UA = process.env.SEC_USER_AGENT || 'macro-dashboard personal research';
    const list = [
      ['AAPL', 320193, '애플', 'm7'], ['MSFT', 789019, '마이크로소프트', 'm7'], ['GOOGL', 1652044, '알파벳', 'm7'], ['AMZN', 1018724, '아마존', 'm7'],
      ['META', 1326801, '메타', 'm7'], ['NVDA', 1045810, '엔비디아', 'm7'], ['TSLA', 1318605, '테슬라', 'm7'],
      ['AVGO', 1730168, '브로드컴', 'ai'], ['AMD', 2488, 'AMD', 'ai'], ['PLTR', 1321655, '팔란티어', 'ai'], ['ORCL', 1341439, '오라클', 'ai'],
      ['CRM', 1108524, '세일즈포스', 'ai'], ['NOW', 1373715, '서비스나우', 'ai'], ['CRWD', 1535527, '크라우드스트라이크', 'ai'], ['ANET', 1596532, '아리스타', 'ai'],
    ];
    const DAY = 864e5;
    const dur = (f) => (Date.parse(f.end) - Date.parse(f.start)) / DAY;
    const near = (x, t, tol) => Math.abs(Date.parse(x) - t) < tol * DAY;
    const out = [];
    for (const [tk, cik, name, group] of list) {
      const { stdout } = await run('curl', ['-sfL', '-m', '90', '-A', UA, `https://data.sec.gov/api/xbrl/companyfacts/CIK${String(cik).padStart(10, '0')}.json`], { maxBuffer: 1 << 28 });
      const facts = JSON.parse(stdout).facts, g = facts['us-gaap'] || {};
      const of = (k, unit = 'USD') => (g[k]?.units?.[unit] || []).filter((f) => /^10-[KQ]/.test(f.form));
      const lastEnd = (a) => a.reduce((m, f) => (f.end > m ? f.end : m), '');
      // 잔액(instant): 기준일 값. 후보 계정 중 그 날짜 값이 있는 첫 번째
      const at = (ks, end) => { for (const k of ks) { const f = of(k).filter((x) => !x.start && x.end === end).at(-1); if (f) return f.val; } return null; };
      // 기간(duration) 최근 12개월 = 마지막 연간 + 올해 누적 − 작년 같은 기간 누적. 후보 중 가장 최근 자료가 있는 계정
      const ttm = (ks) => {
        const cands = ks.map((k) => of(k).filter((f) => f.start)).filter((a) => a.length);
        if (!cands.length) return null;
        const a = cands.reduce((m, c) => (lastEnd(c) > lastEnd(m) ? c : m));
        const e = lastEnd(a), ends = a.filter((f) => f.end === e);
        const ann0 = ends.find((f) => dur(f) > 350);
        if (ann0) return { end: e, v: ann0.val };
        const last = ends.reduce((m, f) => (dur(f) > dur(m) ? f : m)); // 올해 누적(YTD)
        const d = dur(last);
        const prev = a.find((f) => near(f.end, Date.parse(last.end) - 365 * DAY, 12) && Math.abs(dur(f) - d) < 12);
        const ann = a.find((f) => dur(f) > 350 && near(f.end, Date.parse(last.start) - DAY, 12));
        if (!prev || !ann) return null;
        return { end: e, v: ann.val + last.val - prev.val };
      };
      const cashKeys = ['CashAndCashEquivalentsAtCarryingValue', 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents'];
      const end = lastEnd(cashKeys.flatMap((k) => of(k).filter((f) => !f.start)));
      const cash0 = at(cashKeys, end) || 0;
      const sti = at(['MarketableSecuritiesCurrent', 'ShortTermInvestments', 'AvailableForSaleSecuritiesDebtSecuritiesCurrent', 'ShortTermInvestmentsExcludingCashAndCashEquivalents'], end) || 0;
      const lti = at(['MarketableSecuritiesNoncurrent', 'AvailableForSaleSecuritiesDebtSecuritiesNoncurrent', 'LongTermInvestments'], end) || 0;
      // 부채: 장기(비유동) + 1년 안 만기 + 단기 차입(CP 등). 없으면 총액 계정
      const ncur = at(['LongTermDebtNoncurrent', 'LongTermNotesAndLoans', 'LongTermDebtAndCapitalLeaseObligations', 'SeniorLongTermNotes'], end);
      const cur = at(['LongTermDebtCurrent', 'DebtCurrent', 'NotesPayableCurrent', 'LongTermDebtAndCapitalLeaseObligationsCurrent'], end) || 0;
      const st = at(['CommercialPaper', 'ShortTermBorrowings'], end) || 0;
      let debt = ncur !== null ? ncur + cur + st : (at(['LongTermDebt', 'DebtInstrumentCarryingAmount', 'DebtLongtermAndShorttermCombinedAmount'], end) ?? cur) + st;
      const ocf = ttm(['NetCashProvidedByUsedInOperatingActivities']);
      const capex = ttm(['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets', 'PaymentsToAcquireOtherPropertyPlantAndEquipment']);
      const rev = ttm(['RevenueFromContractWithCustomerExcludingAssessedTax', 'Revenues', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'SalesRevenueNet']);
      const gp = ttm(['GrossProfit']);
      const buy = ttm(['PaymentsForRepurchaseOfCommonStock']);
      const acq = ttm(['PaymentsToAcquireBusinessesNetOfCashAcquired']);
      // 주식 수: 표지(dei) 합계 → 희석 가중평균(최근 분기) → 재무상태표 주식 수
      const dei = (facts.dei?.EntityCommonStockSharesOutstanding?.units?.shares || []);
      const de = lastEnd(dei);
      let shares = de >= '2025' ? [...new Map(dei.filter((f) => f.end === de).map((f) => [f.val, f.val])).values()].reduce((t, v) => t + v, 0) : 0;
      if (!shares) { const w = of('WeightedAverageNumberOfDilutedSharesOutstanding', 'shares').filter((f) => f.start); const we = lastEnd(w); const q = w.filter((f) => f.end === we).reduce((m, f) => (!m || dur(f) < dur(m) ? f : m), null); shares = q?.val || 0; }
      if (!shares) { const c = of('CommonStockSharesOutstanding', 'shares'); shares = c.filter((f) => f.end === lastEnd(c)).at(-1)?.val || 0; }
      let price = null;
      try { const p = await yahooDaily(tk, new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10)); price = [...p.values()].at(-1); } catch { /* 가격 없음 */ }
      const B = (v) => (v == null ? null : round(v / 1e9, 2));
      const cash = cash0 + sti;
      const fcf = ocf ? ocf.v - (capex?.v || 0) : null;
      const gm0 = rev && gp ? gp.v / rev.v * 100 : null, gm = gm0 !== null && gm0 > 5 ? gm0 : null; // 매출총이익을 따로 공시하지 않거나(알파벳·메타) 값이 이상한 경우(아마존) 비움
      out.push({ ticker: tk, name, group, asof: end, cash: B(cash), lt_inv: B(lti), debt: B(debt), net_cash: B(cash + lti - debt), ocf_ttm: B(ocf?.v), capex_ttm: B(capex?.v), fcf_ttm: B(fcf), rev_ttm: B(rev?.v), gm: round(gm, 1), buyback_ttm: B(buy?.v), acq_ttm: B(acq?.v), shares_m: round(shares / 1e6, 1), price: round(price, 2), mktcap: price && shares ? B(price * shares) : null });
      await new Promise((r) => setTimeout(r, 300)); // SEC 요청 간격
    }
    save('firms.csv', out, ['ticker', 'name', 'group', 'asof', 'cash', 'lt_inv', 'debt', 'net_cash', 'ocf_ttm', 'capex_ttm', 'fcf_ttm', 'rev_ttm', 'gm', 'buyback_ttm', 'acq_ttm', 'shares_m', 'price', 'mktcap'], 10);
  },

  // 연준 통화정책 보도자료(RSS): FOMC 성명·경제전망·의사록. 새 발표가 정리 글(data/stance_notes.json)보다 새로우면 화면에 "정리 전" 표시
  async fed_feed() {
    const x = await get('https://www.federalreserve.gov/feeds/press_monetary.xml');
    const strip = (t) => t.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&#39;/g, "'").replace(/&amp;/g, '&').trim();
    const rows = [...x.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
      const tag = (n) => strip((it.match(new RegExp(`<${n}>([\\s\\S]*?)</${n}>`)) || [, ''])[1]);
      const title = tag('title'), link = tag('link'), d = new Date(tag('pubDate'));
      const kind = /issues FOMC statement/i.test(title) ? 'statement' : /economic projections/i.test(title) ? 'sep' : /^Minutes of the Federal Open Market Committee/i.test(title) ? 'minutes' : null;
      return kind && !Number.isNaN(+d) ? { date: d.toISOString().slice(0, 10), kind, title: title.replace(/,/g, ' ').replace(/\s+/g, ' '), link } : null;
    }).filter(Boolean);
    // RSS는 최근 것만 주므로 이전 파일과 합침(링크 기준)
    const old = existsSync(new URL('fed_feed.csv', OUT)) ? readFileSync(new URL('fed_feed.csv', OUT), 'utf8').trim().split('\n').slice(1).map((l) => { const [date, kind, title, link] = l.split(','); return { date, kind, title, link }; }) : [];
    const all = [...new Map([...old, ...rows].map((r) => [r.link, r])).values()].sort((a, b) => a.date.localeCompare(b.date));
    save('fed_feed.csv', all, ['date', 'kind', 'title', 'link'], 1);
  },

  // 최근 이벤트(각 종류 직전 3개): 연준·한국은행 기준금리 변경, 미국 고용·CPI 발표
  // 고용·CPI는 ALFRED(FRED 과거 발표 기록)에서 실제 발표일과 그날 처음 발표된 값을 가져옴
  async events() {
    const rows = [];
    const N = 3;
    // 연준: 목표범위 상단·하단이 바뀐 날(시행일)
    const up = await fred('DFEDTARU', '2015-01-01'), lo = await fred('DFEDTARL', '2015-01-01');
    const ud = [...up.keys()].sort();
    const fedCh = [];
    for (let i = 1; i < ud.length; i++) { const a = up.get(ud[i - 1]), b = up.get(ud[i]); if (a !== b) fedCh.push({ kind: 'fed', date: ud[i], ref: '', a: lo.get(ud[i]), b, c: round(b - a, 2) }); }
    rows.push(...fedCh.slice(-N));
    // 한국은행: 월별 값이 바뀐 달 → 그 달 일별 값으로 정확한 날짜
    const bm = await ecos('722Y001', '0101000');
    const months = [...bm.keys()].sort();
    const cand = [];
    for (let i = months.length - 1; i > 0 && cand.length < N + 2; i--) if (bm.get(months[i]) !== bm.get(months[i - 1])) cand.push(months[i]);
    const bok = [];
    for (const m of cand) {
      const ym2 = m.replace('-', '');
      const prevM = months[months.indexOf(m) - 1].replace('-', '');
      const url = (s) => `https://ecos.bok.or.kr/api/StatisticSearch/${ECOS_KEY}/json/kr/${s}/${s + ECOS_PAGE - 1}/722Y001/D/${prevM}25/${ym2}31/0101000`;
      let all = [], s = 1, total = 1;
      while (s <= total) { const j = await get(url(s), 'json'); total = j.StatisticSearch?.list_total_count ?? 0; all = all.concat(j.StatisticSearch?.row || []); s += ECOS_PAGE; }
      all.sort((x, y) => x.TIME.localeCompare(y.TIME));
      for (let i = 1; i < all.length; i++) if (all[i].DATA_VALUE !== all[i - 1].DATA_VALUE) {
        const t = all[i].TIME;
        bok.push({ kind: 'bok', date: `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}`, ref: '', a: +all[i].DATA_VALUE, b: '', c: round(+all[i].DATA_VALUE - +all[i - 1].DATA_VALUE, 2) });
      }
    }
    rows.push(...[...new Map(bok.map((e) => [e.date, e])).values()].sort((x, y) => x.date.localeCompare(y.date)).slice(-N));
    // ALFRED: 발표일 목록
    const vintages = async (id) => {
      const html = await get(`https://alfred.stlouisfed.org/series/downloaddata?seid=${id}`);
      return [...new Set([...html.matchAll(/<option[^>]*value="(\d{4}-\d{2}-\d{2})"/g)].map((m) => m[1]))].sort();
    };
    // 그 발표일에 공개된 데이터(처음 발표 값)
    const asOf = async (id, vd, from) => {
      const t = await get(`https://alfred.stlouisfed.org/graph/alfredgraph.csv?id=${id}&cosd=${from}&vintage_date=${vd}`);
      return t.trim().split('\n').slice(1).map((l) => l.split(',')).filter(([, v]) => v && v !== '.').map(([d, v]) => [d.slice(0, 7), +v]);
    };
    const back = (vd, months) => { const d = new Date(vd); d.setUTCMonth(d.getUTCMonth() - months); return d.toISOString().slice(0, 10); };
    // 고용: 비농업 고용 증감(만 명, 첫 발표 기준)과 실업률
    for (const vd of (await vintages('PAYEMS')).slice(-N)) {
      const p = await asOf('PAYEMS', vd, back(vd, 6)), u = await asOf('UNRATE', vd, back(vd, 6));
      const [m, v] = p[p.length - 1], prev = p[p.length - 2];
      const ur = u.find(([mm]) => mm === m);
      rows.push({ kind: 'jobs', date: vd, ref: m, a: round((v - prev[1]) / 10, 1), b: ur ? ur[1] : '', c: '' });
    }
    // CPI: 전년비(헤드라인·근원, 첫 발표 기준)
    for (const vd of (await vintages('CPIAUCSL')).slice(-N)) {
      const c = await asOf('CPIAUCSL', vd, back(vd, 16)), k = await asOf('CPILFESL', vd, back(vd, 16));
      // 1년 전 달이 미발표(예: 2025년 10월)면 앞뒤 달 평균
      const yoy = (arr) => {
        const [m, v] = arr[arr.length - 1];
        const k = (d) => d.toISOString().slice(0, 7), base = new Date(Date.UTC(+m.slice(0, 4) - 1, +m.slice(5, 7) - 1, 1));
        const get1 = (mm) => arr.find(([x]) => x === mm)?.[1];
        let p = get1(k(base));
        if (p === undefined) { const a = get1(k(new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() - 1, 1)))), b = get1(k(new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 1)))); p = a !== undefined && b !== undefined ? (a + b) / 2 : undefined; }
        return [m, p !== undefined ? round((v / p - 1) * 100, 2) : ''];
      };
      const [m, cy] = yoy(c), [, ky] = yoy(k);
      rows.push({ kind: 'cpi', date: vd, ref: m, a: cy, b: ky, c: '' });
    }
    save('events.csv', rows, ['kind', 'date', 'ref', 'a', 'b', 'c'], 4);
  },

  // 장기 국채(10년·30년, 재발행 포함, 물가연동채 제외) 입찰 결과
  async auctions() {
    const rows = await fd('/v1/accounting/od/auctions_query', `fields=auction_date,security_term,original_security_term,inflation_index_security,bid_to_cover_ratio,high_yield,comp_accepted,indirect_bidder_accepted,direct_bidder_accepted,primary_dealer_accepted&filter=original_security_term:in:(10-Year,30-Year),auction_date:gte:2019-01-01&sort=auction_date`);
    const n = (v) => (v === 'null' || v === '' || v == null ? null : +v);
    const out = rows.filter((r) => r.inflation_index_security !== 'Yes' && n(r.bid_to_cover_ratio) && n(r.comp_accepted)).map((r) => {
      const c = n(r.comp_accepted);
      return {
        date: r.auction_date, term: r.original_security_term === '10-Year' ? '10y' : '30y', reopen: r.security_term !== r.original_security_term ? 1 : 0,
        btc: n(r.bid_to_cover_ratio), yield: n(r.high_yield),
        indirect: round(n(r.indirect_bidder_accepted) / c * 100, 1), direct: round(n(r.direct_bidder_accepted) / c * 100, 1), dealer: round(n(r.primary_dealer_accepted) / c * 100, 1),
      };
    });
    save('auctions.csv', out, ['date', 'term', 'reopen', 'btc', 'yield', 'indirect', 'direct', 'dealer']);
  },

  // 재무부 현금 잔고(TGA, 주간 수요일, 조 달러)
  async tga() {
    const m = await fred('WDTGAL', '2019-01-01');
    save('tga.csv', [...m].sort((a, b) => a[0].localeCompare(b[0])).map(([date, v]) => ({ date, tga: round(v / 1e6, 3) })), ['date', 'tga']);
  },

  // 재정수지(월별, 조 달러): 최근 12개월 합계 세입·세출·적자, 그 달 적자
  async deficit() {
    const r = await fred('MTSR133FMS', '2014-01-01'), o = await fred('MTSO133FMS', '2014-01-01');
    const ms = [...r.keys()].filter((k) => o.has(k)).sort();
    const out = [];
    for (let i = 11; i < ms.length; i++) {
      const w = ms.slice(i - 11, i + 1);
      const rs = w.reduce((a, k) => a + r.get(k), 0) / 1e6, os = w.reduce((a, k) => a + o.get(k), 0) / 1e6;
      out.push({ month: ms[i].slice(0, 7), receipts_12m: round(rs, 3), outlays_12m: round(os, 3), deficit_12m: round(os - rs, 3), deficit_m: round((o.get(ms[i]) - r.get(ms[i])) / 1e6, 3) });
    }
    save('deficit.csv', out, ['month', 'receipts_12m', 'outlays_12m', 'deficit_12m', 'deficit_m']);
  },

  // 시장성 국채 평균 이자율(월말, %)
  async avgrate() {
    const rows = await fd('/v2/accounting/od/avg_interest_rates', `fields=record_date,security_desc,avg_interest_rate_amt&filter=record_date:gte:${START},security_desc:in:(Total%20Marketable,Treasury%20Bills,Treasury%20Notes,Treasury%20Bonds)&sort=record_date`);
    const key = { 'Total Marketable': 'total', 'Treasury Bills': 'bills', 'Treasury Notes': 'notes', 'Treasury Bonds': 'bonds' };
    const by = new Map();
    for (const r of rows) { const k = key[r.security_desc]; if (!k) continue; const o = by.get(r.record_date) || { month: r.record_date.slice(0, 7) }; o[k] = +r.avg_interest_rate_amt; by.set(r.record_date, o); }
    save('avgrate.csv', [...by.values()], ['month', 'total', 'bills', 'notes', 'bonds']);
  },

  // 미국 연방 총부채(일별 → 월말, 조 달러)
  async us_debt() {
    const penny = await fd('/v2/accounting/od/debt_to_penny', `fields=record_date,tot_pub_debt_out_amt,debt_held_public_amt,intragov_hold_amt&filter=record_date:gte:${START}&sort=record_date`);
    const byMonth = new Map(); for (const r of penny) byMonth.set(ym(r.record_date), r);
    save('us_debt.csv', [...byMonth.values()].map((r) => ({
      date: r.record_date, total_tril: round(r.tot_pub_debt_out_amt / 1e12, 4), public_tril: round(r.debt_held_public_amt / 1e12, 4), intragov_tril: round(r.intragov_hold_amt / 1e12, 4),
    })), ['date', 'total_tril', 'public_tril', 'intragov_tril']);
  },

  // 시장성 국채 잔액 구성(월말, 십억 달러) — MSPD Table 1
  async treasury_composition() {
    const mspd = await fd('/v1/debt/mspd/mspd_table_1', `fields=record_date,security_type_desc,security_class_desc,total_mil_amt&filter=record_date:gte:${START},security_type_desc:eq:Marketable&sort=record_date`);
    const key = { Bills: 'bills', Notes: 'notes', Bonds: 'bonds', 'Treasury Inflation-Protected Securities': 'tips', 'Floating Rate Notes': 'frn' };
    const comp = new Map();
    for (const r of mspd) { const k = key[r.security_class_desc]; if (!k) continue; const o = comp.get(r.record_date) || { date: r.record_date }; o[k] = round(r.total_mil_amt / 1000, 1); comp.set(r.record_date, o); }
    save('treasury_composition.csv', [...comp.values()], ['date', 'bills', 'notes', 'bonds', 'tips', 'frn']);
  },

  // 국채 입찰 발행액(발행월·종류별 합계, 십억 달러). 낙찰액, 없으면 공고액
  async treasury_issuance() {
    const auc = await fd('/v1/accounting/od/auctions_query', `fields=issue_date,security_type,total_accepted,offering_amt,inflation_index_security,floating_rate&filter=issue_date:gte:2018-01-01&sort=issue_date`);
    const iss = new Map();
    const today = new Date().toISOString().slice(0, 10);
    for (const r of auc) {
      if (r.issue_date > today) continue;
      const amt = +(r.total_accepted !== 'null' ? r.total_accepted : r.offering_amt); if (!amt) continue;
      const k = r.security_type === 'Bill' ? 'bills' : r.inflation_index_security === 'Yes' ? 'tips' : r.floating_rate === 'Yes' ? 'frn' : r.security_type === 'Bond' ? 'bonds' : 'notes';
      const m = ym(r.issue_date); const o = iss.get(m) || { month: m, bills: 0, notes: 0, bonds: 0, tips: 0, frn: 0 }; o[k] += amt / 1e9; iss.set(m, o);
    }
    save('treasury_issuance.csv', [...iss.values()].sort((a, b) => a.month.localeCompare(b.month)).map((o) => ({ month: o.month, bills: round(o.bills, 1), notes: round(o.notes, 1), bonds: round(o.bonds, 1), tips: round(o.tips, 1), frn: round(o.frn, 1) })),
      ['month', 'bills', 'notes', 'bonds', 'tips', 'frn']);
  },
};

// 명령줄에 이름을 주면 그 묶음만: node scripts/fetch-data.mjs kr_rates us_rates
const only = process.argv.slice(2);
const metaUrl = new URL('meta.json', OUT);
const meta = existsSync(metaUrl) ? JSON.parse(readFileSync(metaUrl, 'utf8')) : { datasets: {} };
const now = new Date().toISOString();
let failed = 0;
for (const [name, job] of Object.entries(jobs)) {
  if (only.length && !only.includes(name)) continue;
  try {
    await job();
    meta.datasets[name] = { ...(meta.datasets[name] || {}), updated: now, error: null };
  } catch (e) {
    failed++;
    // 오류 문장은 공개되는 meta.json에 커밋되므로 Secret 값을 지웁니다(curl 명령줄이 통째로 들어올 수 있음).
    const msg = [process.env.SEC_USER_AGENT, process.env.ECOS_API_KEY]
      .filter((v) => v && v.length > 3)
      .reduce((m, v) => m.split(v).join('***'), String(e.message)).split('\n')[0].slice(0, 300);
    meta.datasets[name] = { ...(meta.datasets[name] || {}), error: msg, failedAt: now };
    console.log(`::warning title=${name} 갱신 실패::${msg}`);
  }
}
meta.checked = now;
writeFileSync(metaUrl, JSON.stringify(meta, null, 2) + '\n');
console.log(failed ? `${failed}개 묶음 실패 (이전 데이터 유지)` : '모두 갱신됨');
if (failed === Object.keys(jobs).length) process.exit(1);
