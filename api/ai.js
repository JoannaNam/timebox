// 타임박스 AI: 적어 둔 글을 일정과 할 일로 나눠 줘요. (키는 서버에만 있어요)
const MODEL = process.env.TIMEBOX_MODEL || 'claude-haiku-5-5';
const MAX_CHARS = 600;
const hits = new Map();                                   // 아주 간단한 사용 제한 (IP당 1시간 30번, 서버가 새로 뜨면 초기화)
function limited(ip) {
  const now = Date.now(), arr = (hits.get(ip) || []).filter(t => now - t < 3600e3);
  arr.push(now); hits.set(ip, arr);
  if (hits.size > 5000) hits.clear();
  return arr.length > 30;
}

const TOOL = {
  name: 'save_items',
  description: '사용자가 적은 글을 일정(event)과 할 일(todo)로 나눈 결과',
  input_schema: {
    type: 'object',
    properties: {
      items: {
        type: 'array', maxItems: 12,
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '짧은 제목. 사용자가 쓴 표현을 최대한 그대로' },
            kind: { type: 'string', enum: ['event', 'todo'], description: '시각이나 때가 정해진 약속·수업·회의는 event, 그 외는 todo' },
            date: { type: 'string', description: 'YYYY-MM-DD. event면 날짜, todo면 마감일. 글에 없으면 생략' },
            start: { type: 'string', description: 'HH:MM (24시간). event이고 시각이 있을 때만' },
            minutes: { type: 'integer', description: 'event 길이(분). 글에 없으면 60' },
          },
          required: ['text', 'kind'],
        },
      },
    },
    required: ['items'],
  },
};

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'POST만 돼요' });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'AI가 아직 연결되지 않았어요' });
  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'x';
  if (limited(ip)) return res.status(429).json({ error: '오늘은 너무 많이 썼어요. 잠시 뒤에 다시 해봐요' });

  const b = typeof req.body === 'string' ? (() => { try { return JSON.parse(req.body); } catch (e) { return {}; } })() : (req.body || {});
  const text = String(b.text || '').trim().slice(0, MAX_CHARS);
  const today = /^\d{4}-\d{2}-\d{2}$/.test(b.today || '') ? b.today : new Date().toISOString().slice(0, 10);
  const dow = '일월화수목금토'.includes(b.dow) && b.dow ? b.dow : '';
  if (!text) return res.status(400).json({ error: '내용이 비어 있어요' });

  const system = [
    '너는 대학생의 하루 계획 앱에서 글을 정리하는 도우미야.',
    `오늘은 ${today}${dow ? ` ${dow}요일` : ''}이야. "내일", "금요일", "다음 주 월요일" 같은 말은 오늘 기준으로 날짜(YYYY-MM-DD)로 바꿔.`,
    '규칙:',
    '- 글을 하나씩의 일로 나눠. 쉼표, 줄바꿈, "그리고"로 이어진 것도 따로 나눠.',
    '- 시각이나 때가 분명한 약속·수업·회의·모임은 kind=event. 나머지는 kind=todo.',
    '- event에 시작 시각만 있고 길이가 없으면 minutes=60. "2시간"이면 120. 오후/저녁 표현이 없는 "3시"는 낮 3시(15:00)로 봐. 새벽 시각은 글에 분명할 때만.',
    '- todo의 date는 마감이 글에 있을 때만 넣어. "까지"가 있으면 그 날이 마감이야. 추측해서 넣지 마.',
    '- 글에 없는 내용을 지어내지 마. text는 사용자가 쓴 말을 살려서 짧게(30자 안팎).',
    '- 반드시 save_items 도구로만 답해.',
  ].join('\n');

  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODEL, max_tokens: 900, system,
        tools: [TOOL], tool_choice: { type: 'tool', name: 'save_items' },
        messages: [{ role: 'user', content: text }],
      }),
    });
    if (!r.ok) {
      const msg = await r.text().catch(() => '');
      console.error('anthropic', r.status, msg.slice(0, 300));
      return res.status(502).json({ error: 'AI가 잠깐 답을 못 했어요. 다시 해봐요' });
    }
    const j = await r.json();
    const tu = (j.content || []).find(c => c.type === 'tool_use');
    const raw = (tu && tu.input && Array.isArray(tu.input.items)) ? tu.input.items : [];
    const items = raw.slice(0, 12).map(x => {
      const o = { text: String(x.text || '').trim().slice(0, 60), kind: x.kind === 'event' ? 'event' : 'todo' };
      if (/^\d{4}-\d{2}-\d{2}$/.test(x.date || '')) o.date = x.date;
      if (o.kind === 'event') {
        if (/^\d{1,2}:\d{2}$/.test(x.start || '')) o.start = x.start.padStart(5, '0');
        o.minutes = Math.max(5, Math.min(720, parseInt(x.minutes, 10) || 60));
        if (!o.start || !o.date) { o.kind = 'todo'; delete o.start; delete o.minutes; }          // 날짜나 시각이 없으면 시간표에 못 놓으니 할 일로
      }
      return o;
    }).filter(o => o.text);
    return res.status(200).json({ items });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: 'AI에 연결하지 못했어요' });
  }
};
