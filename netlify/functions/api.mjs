import { neon } from '@neondatabase/serverless';
import { createHash, timingSafeEqual } from 'node:crypto';

const MAX = 2 * 1024 * 1024;
const digest = (s) => createHash('sha256').update(String(s)).digest();
const fail = (error, status = 400) => Response.json({ error }, { status });
const notFound = () => new Response('앱을 찾을 수 없어요', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });

// 학생 앱은 격리된 상태로 실행: 외부로 데이터를 보낼 수 없고, 갤러리에 접근할 수 없어요.
const CDN = 'https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net';
const CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  `script-src 'unsafe-inline' ${CDN}`,
  `style-src 'unsafe-inline' https://fonts.googleapis.com ${CDN}`,
  'font-src data: https://fonts.gstatic.com',
  'img-src data: blob:',
  'media-src data: blob:',
  "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-src 'none'",
].join('; ');

// 격리 상태에서는 localStorage가 오류를 내므로, 임시 저장소로 바꿔 줘요.
const SHIM = `<script>['localStorage','sessionStorage'].forEach(function(n){var m={};try{window[n].length}catch(e){Object.defineProperty(window,n,{value:{getItem:function(k){return k in m?m[k]:null},setItem:function(k,v){m[k]=String(v)},removeItem:function(k){delete m[k]},clear:function(){m={}}}})}})</script>`;
const BACK = '<a hidden href="/" style="position:fixed;left:8px;bottom:8px;z-index:2147483647;background:#222;color:#fff;padding:8px 14px;border-radius:99px;font:14px sans-serif;text-decoration:none">← 갤러리</a>';

export function prepare(html) {
  const head = /<head(\s[^>]*)?>/i;
  const out = head.test(html) ? html.replace(head, (m) => m + SHIM) : html.replace(/^\uFEFF?(\s*<!doctype[^>]*>)?/i, (m) => m + SHIM);
  const end = out.toLowerCase().lastIndexOf('</body>');
  return end < 0 ? out + BACK : out.slice(0, end) + BACK + out.slice(end);
}

const TABLES = [
  `CREATE TABLE IF NOT EXISTS gallery_hotels (
    id SERIAL PRIMARY KEY, name TEXT NOT NULL, manager TEXT NOT NULL, rooms TEXT NOT NULL,
    pin_hash TEXT NOT NULL, html TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS gallery_visits (
    id SERIAL PRIMARY KEY, hotel_id INTEGER NOT NULL REFERENCES gallery_hotels(id) ON DELETE CASCADE,
    nickname TEXT NOT NULL, emotion TEXT NOT NULL, avatar TEXT NOT NULL, room TEXT NOT NULL, message TEXT NOT NULL,
    approved BOOLEAN NOT NULL DEFAULT FALSE, reply TEXT, reply_approved BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS gallery_comments (
    id SERIAL PRIMARY KEY, hotel_id INTEGER NOT NULL REFERENCES gallery_hotels(id) ON DELETE CASCADE,
    nickname TEXT NOT NULL, cheer TEXT NOT NULL, idea TEXT NOT NULL DEFAULT '',
    approved BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `ALTER TABLE gallery_hotels ADD COLUMN IF NOT EXISTS link TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE gallery_hotels ADD COLUMN IF NOT EXISTS approved BOOLEAN NOT NULL DEFAULT TRUE`,
];

function text(value, label, max) {
  const s = String(value ?? '').trim();
  if (!s || s.length > max) throw Object.assign(new Error(`${label}을(를) ${max}자 안으로 적어 주세요.`), { user: true });
  return s;
}

export function makeHandler(query, env) {
  let ready;
  const same = (a, b) => timingSafeEqual(digest(a), digest(b));
  const previewKey = (id) => digest(`preview:${env.TEACHER_CODE}:${id}`).toString('hex');
  return async (req) => {
    try {
      ready ??= (async () => { for (const t of TABLES) await query(t, []); })().catch((e) => { ready = null; throw e; });
      await ready;
      const url = new URL(req.url);

      if (req.method === 'GET' && url.pathname.startsWith('/play/')) {
        const id = Number(url.pathname.split('/')[2]);
        if (!Number.isInteger(id) || id < 1) return notFound();
        const [app] = await query('SELECT html, approved FROM gallery_hotels WHERE id = $1', [id]);
        const preview = env.TEACHER_CODE && same(url.searchParams.get('t') ?? '', previewKey(id));
        if (!app || (!app.approved && !preview)) return notFound();
        return new Response(prepare(app.html), { headers: {
          'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP,
          'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-cache' } });
      }

      if (req.method !== 'POST') return fail('지원하지 않는 요청이에요.', 405);
      if (!env.CLASS_CODE || !env.TEACHER_CODE) return fail('Netlify 환경변수 CLASS_CODE, TEACHER_CODE를 설정해 주세요.', 500);
      const b = (await req.json().catch(() => null)) ?? {};
      const code = String(b.code ?? '').trim();
      const teacher = same(code, env.TEACHER_CODE.trim());
      if (!teacher && !same(code, env.CLASS_CODE.trim())) return fail('코드가 맞지 않아요.', 401);
      const pinHash = (pin) => digest(`${env.TEACHER_CODE}:${pin}`).toString('hex');
      const ok = () => Response.json({ ok: true });

      if (b.action === 'login') return Response.json({ teacher });
      if (b.action === 'hotels') return Response.json(await query('SELECT id, name, manager FROM gallery_hotels WHERE approved ORDER BY id DESC', []));

      if (b.action === 'hotel') {
        const [hotel] = await query('SELECT id, name, manager, rooms, link FROM gallery_hotels WHERE id = $1 AND approved', [Number(b.id)]);
        if (!hotel) return fail('호텔을 찾을 수 없어요.', 404);
        const visits = await query(`SELECT id, nickname, emotion, avatar, room, message,
          CASE WHEN reply_approved THEN reply END AS reply FROM gallery_visits WHERE hotel_id = $1 AND approved ORDER BY id DESC LIMIT 100`, [hotel.id]);
        return Response.json({ hotel: { ...hotel, rooms: JSON.parse(hotel.rooms) }, visits,
          comments: await query('SELECT nickname, cheer, idea FROM gallery_comments WHERE hotel_id = $1 AND approved ORDER BY id DESC LIMIT 100', [hotel.id]) });
      }

      if (b.action === 'visit') {
        const [hotel] = await query('SELECT id, rooms FROM gallery_hotels WHERE id = $1 AND approved', [Number(b.hotelId)]);
        if (!hotel) return fail('호텔을 찾을 수 없어요.', 404);
        if (!JSON.parse(hotel.rooms).includes(b.room)) return fail('방을 골라 주세요.');
        await query('INSERT INTO gallery_visits (hotel_id, nickname, emotion, avatar, room, message) VALUES ($1,$2,$3,$4,$5,$6)',
          [hotel.id, text(b.nickname, '별명', 12), text(b.emotion, '감정', 10), text(b.avatar, '캐릭터', 8), b.room, text(b.message, '한 줄 마음', 80)]);
        return ok();
      }

      if (b.action === 'comment') {
        const [hotel] = await query('SELECT id FROM gallery_hotels WHERE id = $1 AND approved', [Number(b.hotelId)]);
        if (!hotel) return fail('호텔을 찾을 수 없어요.', 404);
        const idea = String(b.idea ?? '').trim() ? text(b.idea, '보완하면 좋은 점', 100) : '';
        await query('INSERT INTO gallery_comments (hotel_id, nickname, cheer, idea) VALUES ($1,$2,$3,$4)',
          [hotel.id, text(b.nickname, '별명', 12), text(b.cheer, '응원', 100), idea]);
        return ok();
      }

      if (b.action === 'reply') {
        const [row] = await query('SELECT h.pin_hash FROM gallery_visits v JOIN gallery_hotels h ON h.id = v.hotel_id WHERE v.id = $1 AND v.approved', [Number(b.visitId)]);
        if (!row || (!teacher && row.pin_hash !== pinHash(b.pin))) return fail('지배인 비밀번호가 맞지 않아요.', 403);
        await query('UPDATE gallery_visits SET reply = $1, reply_approved = FALSE WHERE id = $2', [text(b.reply, '지배인의 한마디', 80), Number(b.visitId)]);
        return ok();
      }

      if (b.action === 'add') {
        const html = String(b.html ?? '');
        const link = String(b.link ?? '').trim();
        if (link) {
          let u; try { u = new URL(link); } catch { return fail('사이트 주소를 다시 확인해 주세요.'); }
          if (u.protocol !== 'https:' || !(u.hostname.endsWith('.canva.site') || ['canva.com', 'www.canva.com'].includes(u.hostname)) || link.length > 300)
            return fail('캔바에서 게시한 https 주소만 넣을 수 있어요.');
        }
        const rooms = [...new Set(String(b.rooms ?? '').split(',').map((r) => r.trim()).filter(Boolean))];
        const pin = String(b.pin ?? '');
        if (!/<(!doctype|html|body|div)\b/i.test(html)) return fail('HTML 파일이 아닌 것 같아요.');
        if (Buffer.byteLength(html) > MAX) return fail('파일이 너무 커요(2MB까지).');
        if (rooms.length < 5 || rooms.length > 12 || rooms.some((r) => r.length > 20)) return fail('파일 속 방(data-room)은 5~12개, 이름은 20자 안이어야 해요.');
        if (!/^\d{4,8}$/.test(pin)) return fail('지배인 비밀번호는 숫자 4~8자리예요.');
        await query('INSERT INTO gallery_hotels (name, manager, rooms, pin_hash, html, approved, link) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [text(b.name, '호텔 이름', 30), text(b.manager, '지배인 별명', 12), JSON.stringify(rooms), pinHash(pin), html, teacher, link]);
        return ok();
      }
      if (!teacher) return fail('선생님만 할 수 있어요.', 403);

      if (b.action === 'delete') {
        await query('DELETE FROM gallery_hotels WHERE id = $1', [Number(b.id)]);
        return ok();
      }
      if (b.action === 'pending') return Response.json({
        hotels: (await query('SELECT id, name, manager, link FROM gallery_hotels WHERE NOT approved ORDER BY id', [])).map((h) => ({ ...h, key: previewKey(h.id) })),
        visits: await query('SELECT v.id, h.name AS hotel, v.nickname, v.emotion, v.room, v.message FROM gallery_visits v JOIN gallery_hotels h ON h.id = v.hotel_id WHERE NOT v.approved ORDER BY v.id', []),
        comments: await query('SELECT c.id, h.name AS hotel, c.nickname, c.cheer, c.idea FROM gallery_comments c JOIN gallery_hotels h ON h.id = c.hotel_id WHERE NOT c.approved ORDER BY c.id', []),
        replies: await query('SELECT v.id, h.name AS hotel, v.message, v.reply FROM gallery_visits v JOIN gallery_hotels h ON h.id = v.hotel_id WHERE v.reply IS NOT NULL AND NOT v.reply_approved ORDER BY v.id', []),
      });
      if (b.action === 'review') {
        const sql = {
          hotel: ['UPDATE gallery_hotels SET approved = TRUE WHERE id = $1', 'DELETE FROM gallery_hotels WHERE id = $1'],
          visit: ['UPDATE gallery_visits SET approved = TRUE WHERE id = $1', 'DELETE FROM gallery_visits WHERE id = $1'],
          reply: ['UPDATE gallery_visits SET reply_approved = TRUE WHERE id = $1', 'UPDATE gallery_visits SET reply = NULL WHERE id = $1'],
          comment: ['UPDATE gallery_comments SET approved = TRUE WHERE id = $1', 'DELETE FROM gallery_comments WHERE id = $1'],
        }[b.type];
        if (!sql) return fail('알 수 없는 항목이에요.');
        await query(sql[b.ok ? 0 : 1], [Number(b.id)]);
        return ok();
      }
      if (b.action === 'records') return Response.json([
        ...await query(`SELECT v.created_at, h.name AS hotel, h.manager, v.nickname, v.emotion, v.room, v.message, v.reply
          FROM gallery_visits v JOIN gallery_hotels h ON h.id = v.hotel_id ORDER BY v.id`, []),
        ...await query(`SELECT c.created_at, h.name AS hotel, h.manager, c.nickname, c.cheer, c.idea
          FROM gallery_comments c JOIN gallery_hotels h ON h.id = c.hotel_id ORDER BY c.id`, []),
      ]);
      return fail('알 수 없는 요청이에요.');
    } catch (e) {
      if (e.user) return fail(e.message);
      console.error(e);
      return fail('저장 중 문제가 생겼어요.', 500);
    }
  };
}

let handler;
export default async (req) => {
  if (!process.env.DATABASE_URL) return fail('Netlify 환경변수 DATABASE_URL을 설정해 주세요.', 500);
  if (!handler) {
    const sql = neon(process.env.DATABASE_URL);
    handler = makeHandler((t, p) => sql.query(t, p), process.env);
  }
  return handler(req);
};

export const config = { path: ['/api', '/play/:id'] };
