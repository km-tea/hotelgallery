import { neon } from '@neondatabase/serverless';
import { createHash, timingSafeEqual } from 'node:crypto';

const MAX_IMAGE = 150000;
const digest = (s) => createHash('sha256').update(String(s)).digest();
const fail = (error, status = 400) => Response.json({ error }, { status });
const notFound = () => new Response('그림을 찾을 수 없어요', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });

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
  `ALTER TABLE gallery_hotels ADD COLUMN IF NOT EXISTS image TEXT NOT NULL DEFAULT ''`,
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

      // 지배인 그림은 목록과 따로 내려보내 브라우저가 저장해 두게 합니다.
      if (req.method === 'GET' && url.pathname.startsWith('/face/')) {
        const id = Number(url.pathname.split('/')[2]);
        if (!Number.isInteger(id) || id < 1) return notFound();
        const [row] = await query('SELECT image, approved FROM gallery_hotels WHERE id = $1', [id]);
        const preview = env.TEACHER_CODE && same(url.searchParams.get('t') ?? '', previewKey(id));
        const m = row?.image.match(/^data:(image\/(?:png|webp));base64,(.+)$/);
        if (!m || (!row.approved && !preview)) return notFound();
        return new Response(Buffer.from(m[2], 'base64'), { headers: {
          'content-type': m[1], 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=3600' } });
      }

      if (req.method !== 'POST') return fail('지원하지 않는 요청이에요.', 405);
      if (!env.CLASS_CODE || !env.TEACHER_CODE) return fail('Netlify 환경변수 CLASS_CODE, TEACHER_CODE를 설정해 주세요.', 500);
      const b = (await req.json().catch(() => null)) ?? {};
      const code = String(b.code ?? '').trim();
      const teacher = same(code, env.TEACHER_CODE.trim());
      if (!teacher && !same(code, env.CLASS_CODE.trim())) return fail('코드가 맞지 않아요.', 401);
      const ok = () => Response.json({ ok: true });

      if (b.action === 'login') return Response.json({ teacher });
      if (b.action === 'hotels') return Response.json(await query('SELECT id, name, manager, link FROM gallery_hotels WHERE approved ORDER BY id DESC', []));

      if (b.action === 'hotel') {
        const [hotel] = await query('SELECT id, name, manager, link FROM gallery_hotels WHERE id = $1 AND approved', [Number(b.id)]);
        if (!hotel) return fail('호텔을 찾을 수 없어요.', 404);
        return Response.json({ hotel,
          comments: await query('SELECT nickname, cheer, idea FROM gallery_comments WHERE hotel_id = $1 AND approved ORDER BY id DESC LIMIT 100', [hotel.id]) });
      }

      if (b.action === 'comment') {
        const [hotel] = await query('SELECT id FROM gallery_hotels WHERE id = $1 AND approved', [Number(b.hotelId)]);
        if (!hotel) return fail('호텔을 찾을 수 없어요.', 404);
        const idea = String(b.idea ?? '').trim() ? text(b.idea, '보완하면 좋은 점', 100) : '';
        await query('INSERT INTO gallery_comments (hotel_id, nickname, cheer, idea) VALUES ($1,$2,$3,$4)',
          [hotel.id, text(b.nickname, '별명', 12), text(b.cheer, '응원', 100), idea]);
        return ok();
      }

      if (b.action === 'add') {
        const image = String(b.image ?? '');
        const link = String(b.link ?? '').trim();
        let u; try { u = new URL(link); } catch { return fail('캔바 사이트 주소를 넣어 주세요.'); }
        if (u.protocol !== 'https:' || !(u.hostname.endsWith('.canva.site') || ['canva.com', 'www.canva.com'].includes(u.hostname)) || link.length > 300)
          return fail('캔바에서 게시한 https 주소만 넣을 수 있어요.');
        if (!/^data:image\/(png|webp);base64,[A-Za-z0-9+/=]+$/.test(image) || image.length > MAX_IMAGE) return fail('지배인 그림을 올려 주세요.');
        await query('INSERT INTO gallery_hotels (name, manager, rooms, pin_hash, html, approved, link, image) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [text(b.name, '호텔 이름', 30), text(b.manager, '지배인 별명', 12), '[]', '', '', teacher, link, image]);
        return ok();
      }
      if (!teacher) return fail('선생님만 할 수 있어요.', 403);

      if (b.action === 'delete') {
        await query('DELETE FROM gallery_hotels WHERE id = $1', [Number(b.id)]);
        return ok();
      }
      if (b.action === 'pending') return Response.json({
        hotels: (await query('SELECT id, name, manager, link FROM gallery_hotels WHERE NOT approved ORDER BY id', [])).map((h) => ({ ...h, key: previewKey(h.id) })),
        comments: await query('SELECT c.id, h.name AS hotel, c.nickname, c.cheer, c.idea FROM gallery_comments c JOIN gallery_hotels h ON h.id = c.hotel_id WHERE NOT c.approved ORDER BY c.id', []),
      });
      // 화면에 보인 항목만 한꺼번에 승인합니다(그 사이 새로 온 것은 남겨 둡니다).
      if (b.action === 'approveAll') {
        const table = { hotel: 'gallery_hotels', comment: 'gallery_comments' }[b.type];
        const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Number.isInteger).slice(0, 500);
        if (!table || !ids.length) return fail('승인할 항목이 없어요.');
        await query(`UPDATE ${table} SET approved = TRUE WHERE id IN (${ids.map((_, i) => `$${i + 1}`)})`, ids);
        return ok();
      }

      if (b.action === 'review') {
        const sql = {
          hotel: ['UPDATE gallery_hotels SET approved = TRUE WHERE id = $1', 'DELETE FROM gallery_hotels WHERE id = $1'],
          comment: ['UPDATE gallery_comments SET approved = TRUE WHERE id = $1', 'DELETE FROM gallery_comments WHERE id = $1'],
        }[b.type];
        if (!sql) return fail('알 수 없는 항목이에요.');
        await query(sql[b.ok ? 0 : 1], [Number(b.id)]);
        return ok();
      }
      if (b.action === 'records') return Response.json(await query(`SELECT c.created_at, h.name AS hotel, h.manager, c.nickname, c.cheer, c.idea
        FROM gallery_comments c JOIN gallery_hotels h ON h.id = c.hotel_id ORDER BY c.id`, []));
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

export const config = { path: ['/api', '/face/:id'] };
