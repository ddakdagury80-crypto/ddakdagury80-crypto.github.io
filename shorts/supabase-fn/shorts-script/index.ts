// ============================================================================
// 쇼핑쇼츠 메이커 · 무료 AI 상품 맞춤 대본 Edge Function (shorts-script)
// 배포 설정: verify_jwt = false (비로그인·익명 사용자도 부를 수 있다)
//
// 요청: POST /functions/v1/shorts-script
//   apikey: <공개(publishable) 키>   Content-Type: application/json
//   본문 {
//     name, spokenName, benefits[], audience, price,
//     length (15|22|30|45|60), style (drama|honest|tip|compare|flash),
//     kind ('food'|'item'), kindDetail
//   }
//
// 응답(공통): JSON
//   200 { ok:true, model, hooks:[{sub,line}×3], scenes:[{role,sub,line,tip}×6], desc }
//   200 { ok:false, fallback:true, reason }   두 모델 모두 실패 → 클라이언트가 로컬 대본 유지
//   400 { ok:false, error:'bad_request' | 'empty_name' | 'empty_benefits', message }
//   405 { ok:false, error:'method_not_allowed' }
//
// 환경변수(Edge Function 시크릿): GEMINI_API_KEY (구글 AI Studio 무료 등급 키)
//   · 키는 이 서버 시크릿에만 있다. 브라우저(클라이언트) 코드에는 절대 넣지 않는다.
//   · 키 값·요청 본문·모델 응답 원문은 로그·응답에 남기지 않는다(상태 코드·오류 코드만 기록).
//
// 모델: 1순위 gemini-3.5-flash-lite → 실패(429/503/그 밖의 오류·빈 응답) 시 2순위 gemini-3.1-flash-lite 자동 재시도
// ============================================================================

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const SHORTS_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'];
const GEMINI_API_KEY = Deno.env.get('GEMINI_API_KEY') ?? '';

const CLIENT_BUDGET_MS = 7600;   // 클라이언트는 8초에 끊는다 → 그 안에 두 모델 재시도까지 끝낸다
const PER_MODEL_TIMEOUT_MS = 5200;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Max-Age': '86400'
};

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanLine(value: unknown, max: number): string {
  return cleanText(value, max).replace(/\s*\n+\s*/g, ' ').trim();
}

type Hook = { sub: string; line: string };
type SceneRole = 'hook' | 'pain' | 'demo1' | 'demo2' | 'benefit' | 'cta';
type Scene = { role: SceneRole; sub: string; line: string; tip: string };

const ROLE_ORDER: SceneRole[] = ['hook', 'pain', 'demo1', 'demo2', 'benefit', 'cta'];

// 15/30/45/60초 장면 시간표 (쇼핑쇼츠 메이커 buildScenes 와 동일)
const DURATIONS: Record<number, number[]> = {
  15: [3, 2, 3, 3, 2, 2],
  22: [3, 4, 5, 5, 3, 2],
  30: [3, 6, 7, 7, 4, 3],
  45: [3, 8, 10, 10, 8, 6],
  60: [4, 11, 14, 15, 10, 6]
};

const STYLE_INFO: Record<string, { label: string; guide: string }> = {
  honest: { label: '솔직 후기형', guide: '직접 써 보고 느낀 점을 솔직하게 말하듯 해요체로 쓴다.' },
  tip: { label: '생활 꿀팁형', guide: '알아 두면 좋은 생활 꿀팁을 알려 주듯 "이것만 보세요" 식의 해요체로 쓴다.' },
  compare: { label: '비교 추천형', guide: '다른 제품과 견줘서 고른 이유를 짚어 주듯 해요체로 쓴다.' },
  drama: { label: '드라마 상황극형', guide: '일상 속 짧은 상황극의 대사처럼 짧고 감정이 살아 있는 구어체(해요체 섞인 반말)로 쓴다.' },
  flash: { label: '마감 특가형', guide: '오늘까지라는 마감 느낌을 살려 빠르게 챙기라고 말하듯 해요체로 쓴다.' }
};

// 어느 상품에나 붙는 뻔한 상용구·빈말 — 하나라도 나오면 그 응답은 버리고 다음 모델(또는 로컬 대본)로 간다
const BANNED_PHRASES = [
  '공간이 확 깔끔', '공간이 깔끔', '공간을 깔끔', '설치도 간단', '삶의 질', '인생템', '강력 추천',
  '가성비가 좋아', '정리도 금방', '정리도 간단', '꺼내 보자마자 느낌이 달라', '만져 보면 진짜 놀라',
  '직접 써 보면 바로 느껴지', '한 번 써 보면 왜 인기', '하루에 몇 번씩 손이 가는', '관리가 쉬워서 매일',
  '자주 쓰는 물건이라 더 만족', '이 정도면 충분히 해 볼 만', '비슷한 가격대 제품들 중에서도', '일상이 편리해져',
  '활용도가 높아', '누구나 쉽게 사용', '매일 쓰기 좋은', '쓰기 편한 데일리', '완벽해요', '만족스러워요',
  '실용적이에요', '합리적인 가격', '가성비 최고', '요즘 핫한', '없어서 못 사는', '강추합니다', '대박나세요', '필수템',
  '누구나 가지고 있는', '요즘 다들 쓰는', '후회 없는 선택'
];

type ScriptInput = {
  name: string;
  spokenName: string;
  benefits: string[];
  audience: string;
  price: string;
  length: number;
  style: string;
  kind: string;
  kindDetail: string;
};

function normalizeInput(body: Record<string, unknown>): ScriptInput {
  const rawLen = Number(body.length);
  const length = DURATIONS[rawLen] ? rawLen : 30;
  const style = (typeof body.style === 'string' && STYLE_INFO[body.style]) ? body.style : 'honest';
  const benefitsRaw = Array.isArray(body.benefits) ? body.benefits : [];
  const benefits: string[] = [];
  for (const b of benefitsRaw) {
    const t = cleanLine(b, 80);
    if (t && benefits.indexOf(t) === -1) benefits.push(t);
    if (benefits.length >= 3) break;
  }
  return {
    name: cleanLine(body.name, 60),
    spokenName: cleanLine(body.spokenName, 60),
    benefits,
    audience: cleanLine(body.audience, 40),
    price: cleanLine(body.price, 80),
    length,
    style,
    kind: body.kind === 'food' ? 'food' : 'item',
    kindDetail: cleanText(body.kindDetail, 200)
  };
}

function buildSystemPrompt(): string {
  return [
    '너는 한국어 쇼핑 숏폼(인스타 릴스·유튜브 쇼츠) 대본 작가야. 주어진 상품 하나만을 위한 진짜 맞춤 대본을 쓴다.',
    '',
    '[가장 중요한 규칙 — 빈말·상용구 금지]',
    '- 어느 상품에나 붙는 뻔한 상용구·빈말을 절대 쓰지 마. 다음은 그대로 쓰면 안 되는 예시야:',
    '  "설치도 간단하고 공간이 확 깔끔해져요", "삶의 질이 달라져요", "인생템", "강력 추천합니다", "가성비가 좋아요",',
    '  "정리도 금방이죠", "다음 날 또 꺼내 쓰기 편해요", "직접 써 보면 바로 느껴지죠", "꺼내 보자마자 느낌이 달라요",',
    '  "한 번 써 보면 왜 인기인지 알게 돼요", "하루에 몇 번씩 손이 가는 물건이에요", "관리가 쉬워서 매일 쓰기 좋아요",',
    '  "이 정도면 충분히 해 볼 만해요", "활용도가 높아요", "일상이 편리해져요", "만족스러워요", "실용적이에요"',
    '- 대신 상품명과 핵심 장점에 적힌 구체적인 기능·수치·사용 상황을 대사에 직접 말해.',
    '- 예시: 상품이 "샤워 수온 표시계"이고 장점이 "실시간 숫자 온도 표시, 전기·건전지 불필요, 물 온도 색깔 구분"이면',
    '  "물 온도가 숫자로 바로 보여서", "손 대보고 놀랄 일 없고", "파란색·빨간색 색깔로 확인"처럼 온도 이야기를 직접 하고,',
    '  "공간이 깔끔"처럼 그 상품과 상관없는 말은 절대 쓰지 않는다.',
    '- 상품명·핵심 장점에 없는 효능·수치·재질을 지어내지 마. 입력된 장점을 넘어서는 주장은 하지 않는다.',
    '- 색깔·색상·부품·기능·수치를 새로 만들지 마. 장점이 "물 온도 색깔 구분"처럼만 적혀 있으면 파란색·빨간색처럼 장점에서 바로 알 수 있는 표현만 쓰고, "초록색", "LED", "수력 발전", "몇 분", "몇 도" 같은 말은 장점에 없으면 쓰지 않는다.',
    '- "화상", "부상", "사고"처럼 겁을 주는 표현은 쓰지 마. 대신 "손 대보고 놀랄 일", "물 온도 맞추느라 기다리는 일" 같은 실제 불편으로 공감해 준다.',
    '- 설치 방법은 장점에 적힌 것만 말하고, 장점에 없으면 설치를 단정하지 마("달기만 하면 끝" 같은 말은 장점에 설치 이야기가 있을 때만).',
    '- 가격은 주어진 숫자만 그대로 말하고, 없는 금액 차이나 할인율을 계산해서 새로 만들지 마.',
    '- 상품명이나 장점에 있는 낱말(예: 온도, 수온, 수압, 필터, 밀봉, 진공, 냄새, 배수구, 충전, 무선, 보온, 보냉, 살균, 청소, 마사지, 온열)을 대사 안에 실제로 등장시켜.',
    '',
    '[6장면 구성 — 반드시 이 순서와 role 값]',
    '1. hook   — 0~3초 첫 마디. 시선을 끄는 구체적인 한 방(상품 장점이 드러나게). scenes[0]은 hooks[0]과 같은 문장으로.',
    '2. pain   — 시청자의 실제 불편·고민에 공감(이 상품이 해결하는 바로 그 상황).',
    '3. demo1  — 사용 시연 ①: 모델이 직접 보여 주며 이 상품의 첫 번째 장점이 어떻게 작동하는지 구체적으로 말한다.',
    '4. demo2  — 사용 시연 ②: 두 번째·세 번째 장점과 마무리 사용 모습을 구체적으로 말한다.',
    '5. benefit — 가격·혜택: 주어진 가격 정보만 사실대로 말한다(가격이 없으면 설명란을 안내).',
    '6. cta    — 아래 링크에서 확인하라는 행동 유도.',
    '',
    '[말투·길이 규칙]',
    '- 말투 스타일에 맞춰 써. 대사(line)는 배우가 카메라 앞에서 말하듯 구어체로, "~이에요" 설명문 나열이나 "그리고/게다가/첫째" 같은 접속사는 피한다.',
    '- 각 장면의 대사(line)는 그 장면 시간 동안 읽힐 길이로 쓴다. 한국어 말하기 기준 1초에 공백 제외 약 6~7자다.',
    '  장면 시간표(초): 15초=[3,2,3,3,2,2] / 22초=[3,4,5,5,3,2] / 30초=[3,6,7,7,4,3] / 45초=[3,8,10,10,8,6] / 60초=[4,11,14,15,10,6]',
    '- 화면 자막(sub)은 짧고 굵게(공백 포함 8~16자 안팎). 대사(line)는 300자, 자막은 100자, tip은 160자 안으로.',
    '- hooks는 서로 다른 느낌의 첫 마디 후보 3개. 각 후보의 sub는 짧은 자막, line은 첫 대사.',
    '- desc는 인스타/쇼츠 설명란 문구: 첫 줄에 추천 대상과 상품명, 핵심 장점을 "✔ " 목록으로, 가격이 있으면 가격 줄, 마지막에 "자세한 내용은 아래 링크에서 확인하세요." (해시태그는 넣지 않는다).',
    '- 응답은 반드시 JSON 객체 하나만. 설명 문장·코드블록 표시를 붙이지 마.',
    '',
    'JSON 형식:',
    '{"hooks":[{"sub":"...","line":"..."},{"sub":"...","line":"..."},{"sub":"...","line":"..."}],',
    '"scenes":[{"role":"hook","sub":"...","line":"...","tip":"..."},',
    '{"role":"pain","sub":"...","line":"...","tip":"..."},',
    '{"role":"demo1","sub":"...","line":"...","tip":"..."},',
    '{"role":"demo2","sub":"...","line":"...","tip":"..."},',
    '{"role":"benefit","sub":"...","line":"...","tip":"..."},',
    '{"role":"cta","sub":"...","line":"...","tip":"..."}],',
    '"desc":"..."}'
  ].join('\n');
}

function buildUserPrompt(input: ScriptInput): string {
  const durs = DURATIONS[input.length] || DURATIONS[30];
  const style = STYLE_INFO[input.style] || STYLE_INFO.honest;
  const lines: string[] = [
    '[상품 정보]',
    '- 상품명: ' + input.name + (input.spokenName && input.spokenName !== input.name ? ' (읽는 이름: ' + input.spokenName + ')' : ''),
    '- 종류: ' + (input.kind === 'food' ? '먹는 음식' : '쓰는 물건') + (input.kindDetail ? ' / ' + input.kindDetail : ''),
    '- 핵심 장점:'
  ];
  if (input.benefits.length) {
    input.benefits.forEach((b, i) => lines.push('  ' + (i + 1) + ') ' + b));
  } else {
    lines.push('  (입력 없음)');
  }
  lines.push('- 추천 대상: ' + (input.audience || '입력 안 함'));
  lines.push('- 가격: ' + (input.price && input.price !== '가격 정보 없음' ? input.price : '입력 안 함(가격은 설명란 안내로)'));
  lines.push('- 영상 길이: ' + input.length + '초 (장면 시간 ' + durs.join(' / ') + '초)');
  lines.push('- 말투 스타일: ' + style.label + ' — ' + style.guide);
  lines.push('');
  lines.push('위 상품 하나만을 위한 쇼핑 쇼츠 대본을 JSON으로 써 줘.');
  lines.push('특히 demo1·demo2 대사에는 위 핵심 장점의 구체적인 기능·수치·상황을 직접 넣어 줘.');
  return lines.join('\n');
}

type GeminiResult = { ok: boolean; text?: string; status: number; reason: string };

async function callGemini(model: string, systemPrompt: string, userPrompt: string, timeoutMs: number): Promise<GeminiResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch (_) {} }, timeoutMs);
  try {
    const url = GEMINI_API_BASE + '/' + encodeURIComponent(model) + ':generateContent';
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.85,
          topP: 0.95,
          maxOutputTokens: 3200,
          responseMimeType: 'application/json'
        }
      }),
      signal: controller.signal
    });
    const status = res.status;
    if (!res.ok) {
      console.warn('[shorts-script] model ' + model + ' failed status=' + status);
      if (status === 429) return { ok: false, status, reason: 'rate_limited' };
      if (status === 503) return { ok: false, status, reason: 'unavailable' };
      return { ok: false, status, reason: 'upstream_' + status };
    }
    let data: any = null;
    try { data = await res.json(); } catch (_) { data = null; }
    const candidate = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
    const parts = candidate && candidate.content && Array.isArray(candidate.content.parts) ? candidate.content.parts : [];
    let text = parts.map((p: any) => (p && typeof p.text === 'string') ? p.text : '').join('');
    text = text.replace(/\r\n/g, '\n').trim();
    const finishReason = candidate && candidate.finishReason ? String(candidate.finishReason) : '';
    if (finishReason === 'MAX_TOKENS' && text) {
      // 출력이 잘렸으면 JSON 이 깨지므로 잘라 쓰지 않고 다음 시도로 넘긴다
      console.warn('[shorts-script] model ' + model + ' truncated');
      return { ok: false, status: 200, reason: 'truncated' };
    }
    if (finishReason && finishReason !== 'STOP' && !text) {
      return { ok: false, status: 200, reason: 'blocked' };
    }
    if (!text) return { ok: false, status: 200, reason: 'empty_reply' };
    return { ok: true, text, status: 200, reason: 'ok' };
  } catch (err) {
    const aborted = err && (err as any).name === 'AbortError';
    console.warn('[shorts-script] model ' + model + ' error ' + (aborted ? 'timeout' : 'network'));
    return { ok: false, status: 0, reason: aborted ? 'timeout' : 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonLoose(text: string): any {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(t); } catch (_) {}
  const first = t.indexOf('{');
  const last = t.lastIndexOf('}');
  if (first !== -1 && last > first) {
    try { return JSON.parse(t.slice(first, last + 1)); } catch (_) {}
  }
  return null;
}

function normalizeRole(value: unknown): SceneRole | null {
  const r = String(value == null ? '' : value).toLowerCase().replace(/[\s_-]/g, '');
  if (r === 'hook' || r === '훅' || r === 'intro') return 'hook';
  if (r === 'pain' || r === 'empathy' || r === '공감' || r === 'problem') return 'pain';
  if (r === 'demo1' || r === 'show1' || r === 'demonstration1' || r === '시연1') return 'demo1';
  if (r === 'demo2' || r === 'show2' || r === 'demonstration2' || r === '시연2') return 'demo2';
  if (r === 'benefit' || r === 'price' || r === '가격' || r === '가격혜택') return 'benefit';
  if (r === 'cta' || r === 'calltoaction' || r === '행동유도' || r === 'outro') return 'cta';
  return null;
}

function containsBanned(text: string): string {
  for (const phrase of BANNED_PHRASES) {
    if (text.indexOf(phrase) !== -1) return phrase;
  }
  return '';
}

type ParsedScript = { hooks: Hook[]; scenes: Scene[]; desc: string };

function validateScript(raw: any): { ok: boolean; script?: ParsedScript; reason?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'not_object' };

  const hooks: Hook[] = [];
  const rawHooks = Array.isArray(raw.hooks) ? raw.hooks : [];
  for (const h of rawHooks) {
    if (hooks.length >= 3) break;
    let sub = '', line = '';
    if (typeof h === 'string') {
      line = cleanLine(h, 120);
    } else if (h && typeof h === 'object') {
      const rec = h as Record<string, unknown>;
      sub = cleanLine(rec.sub, 40);
      line = cleanLine(rec.line, 160);
      if (!line && rec.text) line = cleanLine(rec.text, 160);
    }
    if (!line) continue;
    if (!sub) sub = line.slice(0, 14);
    hooks.push({ sub, line });
  }
  if (!hooks.length) return { ok: false, reason: 'no_hooks' };

  const rawScenes = Array.isArray(raw.scenes) ? raw.scenes : [];
  const byRole: Record<string, Scene> = {};
  const extra: Scene[] = [];
  for (const s of rawScenes) {
    if (!s || typeof s !== 'object') continue;
    const rec = s as Record<string, unknown>;
    const role = normalizeRole(rec.role != null ? rec.role : rec.phase);
    const sub = cleanLine(rec.sub, 60);
    const line = cleanLine(rec.line, 300);
    const tip = cleanLine(rec.tip, 160);
    if (!line) continue;
    if (!role) continue;
    if (byRole[role]) continue;
    byRole[role] = { role, sub: sub || line.slice(0, 14), line, tip };
  }
  // 장면이 6개보다 많거나 일부 role 이름이 달라도, 순서대로 6개면 role을 순서대로 채워 준다
  if (ROLE_ORDER.some(r => !byRole[r])) {
    const ordered: Scene[] = [];
    for (const s of rawScenes) {
      if (s && typeof s === 'object') {
        const rec = s as Record<string, unknown>;
        const line = cleanLine(rec.line, 300);
        const sub = cleanLine(rec.sub, 60);
        const tip = cleanLine(rec.tip, 160);
        if (line) ordered.push({ role: 'hook', sub: sub || line.slice(0, 14), line, tip });
      }
    }
    if (ordered.length === ROLE_ORDER.length) {
      ordered.forEach((s, i) => { s.role = ROLE_ORDER[i]; byRole[ROLE_ORDER[i]] = s; });
    } else {
      return { ok: false, reason: 'missing_scenes' };
    }
  }
  const scenes: Scene[] = ROLE_ORDER.map(r => byRole[r]);
  if (scenes.length !== 6) return { ok: false, reason: 'scene_count' };

  let desc = '';
  if (typeof raw.desc === 'string') desc = cleanText(raw.desc, 700);
  else if (typeof raw.description === 'string') desc = cleanText(raw.description, 700);

  // 첫 장면은 첫 후보 훅과 같은 문장으로 맞춘다
  scenes[0].sub = hooks[0].sub;
  scenes[0].line = hooks[0].line;

  // 어느 상품에나 붙는 빈말·상용구가 하나라도 섞이면 이 응답은 쓰지 않는다
  const allText = [hooks.map(h => h.sub + ' ' + h.line).join(' '), scenes.map(s => s.sub + ' ' + s.line + ' ' + s.tip).join(' '), desc].join(' ');
  const banned = containsBanned(allText);
  if (banned) {
    console.warn('[shorts-script] banned phrase detected -> reject');
    return { ok: false, reason: 'banned_phrase' };
  }

  return { ok: true, script: { hooks, scenes, desc } };
}

Deno.serve(async (req: Request): Promise<Response> => {
  const method = req.method.toUpperCase();
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (method !== 'POST') return jsonResponse({ ok: false, error: 'method_not_allowed', message: 'POST 로 불러 주세요.' }, 405);

  let body: Record<string, unknown> = {};
  try {
    const parsed = await req.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    else return jsonResponse({ ok: false, error: 'bad_request', message: '요청 형식이 올바르지 않아요.' }, 400);
  } catch (_) {
    return jsonResponse({ ok: false, error: 'bad_request', message: '요청 형식이 올바르지 않아요.' }, 400);
  }

  const input = normalizeInput(body);
  if (!input.name) return jsonResponse({ ok: false, error: 'empty_name', message: '상품명이 비어 있어요.' }, 400);
  if (!input.benefits.length) return jsonResponse({ ok: false, error: 'empty_benefits', message: '핵심 장점이 비어 있어요.' }, 400);

  if (!GEMINI_API_KEY) {
    console.warn('[shorts-script] GEMINI_API_KEY secret is not configured');
    return jsonResponse({ ok: false, fallback: true, reason: 'not_configured' }, 200);
  }

  const systemPrompt = buildSystemPrompt();
  const userPrompt = buildUserPrompt(input);
  const startedAt = Date.now();
  let lastReason = 'unknown';
  const attempts: string[] = [];
  // 1순위 모델 → 2순위 모델 → 시간이 남으면 한 바퀴 더. 8초 예산 안에서 최대 4번까지 시도한다.
  const tryList = [SHORTS_MODELS[0], SHORTS_MODELS[1], SHORTS_MODELS[0], SHORTS_MODELS[1]];

  for (let i = 0; i < tryList.length; i++) {
    const model = tryList[i];
    const remaining = CLIENT_BUDGET_MS - (Date.now() - startedAt);
    if (remaining < 900) { lastReason = 'budget_exhausted'; attempts.push('budget'); break; }
    const timeoutMs = Math.min(PER_MODEL_TIMEOUT_MS, remaining);
    const result = await callGemini(model, systemPrompt, userPrompt, timeoutMs);
    if (result.ok && result.text) {
      const parsed = parseJsonLoose(result.text);
      if (parsed) {
        const checked = validateScript(parsed);
        if (checked.ok && checked.script) {
          return jsonResponse({
            ok: true,
            model,
            hooks: checked.script.hooks,
            scenes: checked.script.scenes,
            desc: checked.script.desc,
            attempts: attempts.concat(model + ':ok')
          }, 200);
        }
        console.warn('[shorts-script] model ' + model + ' script rejected reason=' + (checked.reason || 'invalid'));
        lastReason = checked.reason || 'invalid_script';
        attempts.push(model + ':' + lastReason);
      } else {
        console.warn('[shorts-script] model ' + model + ' json parse failed');
        lastReason = 'invalid_json';
        attempts.push(model + ':invalid_json');
      }
    } else {
      lastReason = result.reason || 'error';
      attempts.push(model + ':' + lastReason);
    }
    // 429·503·타임아웃·검증 실패 모두 다음 시도로 넘긴다
  }
  return jsonResponse({ ok: false, fallback: true, reason: lastReason, attempts }, 200);
});
