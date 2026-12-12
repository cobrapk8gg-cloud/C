/**
 * 🎛️ Translation Studio API — ربط استوديو الترجمة الخارجي بموقع «قمر الروايات».
 *
 * الفكرة: الاستوديو يقرأ نصوص الفصول الأصلية (Firestore) ويكتب الترجمة العربية
 * مكانها، بنفس مسار الكتابة الذي يستخدمه المترجم الذكي (Firestore + المرآة +
 * بيانات الفصل في Mongo). فلا حاجة لأي تغيير في نموذج البيانات.
 *
 * المصادقة: توكن دائم مستقل (HMAC) — لا يمنح أي صلاحية على مسارات الإدارة
 * الأخرى، بخلاف JWT المستخدم. يُنشأ مرة واحدة عبر:
 *
 *   POST /api/studio/token
 *   headers: { x-api-secret: <STUDIO_SECRET أو SCRAPER_SECRET> }
 *
 * ثم كل طلبات الاستوديو:  Authorization: Bearer <token>
 */
const crypto = require('crypto');
const mongoose = require('mongoose');

const Novel = require('../models/novel.model.js');
const ChapterContentMirror = require('../models/chapterContentMirror.model.js');
const chapterMirror = require('../services/chapterMirror.service.js');

// نفس سرّ السكرابر الافتراضي حتى يعمل الربط بلا أي متغيرات بيئة جديدة.
// يمكن تجاوزه عبر STUDIO_SECRET أو SCRAPER_SECRET.
const FALLBACK_SECRET =
    'Zeusndndjddnejdjdjdejekk29393838msmskxcm9239484jdndjdnddjj99292938338zeuslojdnejxxmejj82283849';
const STUDIO_SECRET = process.env.STUDIO_SECRET || process.env.SCRAPER_SECRET || FALLBACK_SECRET;
const TOKEN_TTL_DAYS = 3650; // عشر سنوات

function b64(value) {
    return Buffer.from(value).toString('base64url');
}

function safeEqual(a, b) {
    const ba = Buffer.from(String(a));
    const bb = Buffer.from(String(b));
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

function signStudioToken(days = TOKEN_TTL_DAYS) {
    const payload = {
        v: 1,
        scope: 'studio',
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + days * 86400,
    };
    const body = b64(JSON.stringify(payload));
    const sig = crypto.createHmac('sha256', STUDIO_SECRET).update(body).digest('base64url');
    return { token: `${body}.${sig}`, payload };
}

function verifyStudioToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [body, sig] = token.split('.');
    if (!body || !sig) return null;
    const expected = crypto.createHmac('sha256', STUDIO_SECRET).update(body).digest('base64url');
    if (!safeEqual(sig, expected)) return null;
    try {
        const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
        if (payload.scope !== 'studio') return null;
        if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
        return payload;
    } catch {
        return null;
    }
}

function requireStudio(req, res, next) {
    const header = req.headers['authorization'] || '';
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    if (!verifyStudioToken(token)) {
        return res.status(401).json({ message: 'Studio token required' });
    }
    next();
}

/* ───────────────────────── كشف لغة النص ───────────────────────── */
function detectLang(text) {
    const sample = String(text || '').slice(0, 4000);
    if (!sample.trim()) return 'unknown';
    const count = (re) => (sample.match(re) || []).length;
    const cjk = count(/[\u3400-\u9fff]/g);
    const hiragana = count(/[\u3040-\u30ff]/g);
    const hangul = count(/[\uac00-\ud7af]/g);
    const cyrillic = count(/[\u0400-\u04ff]/g);
    const arabic = count(/[\u0600-\u06ff]/g);
    const latin = count(/[A-Za-z]/g);
    const letters = sample.replace(/[^\p{L}]/gu, '').length || 1;
    const share = (n) => n / letters;
    if (share(hangul) > 0.3) return 'ko';
    if (share(hiragana) > 0.15) return 'ja';
    if (share(cjk) > 0.3) return 'zh';
    if (share(cyrillic) > 0.4) return 'ru';
    if (share(arabic) > 0.4) return 'ar';
    if (share(latin) > 0.4) return 'en';
    return 'unknown';
}

function hashContent(content) {
    return crypto.createHash('sha1').update(String(content || '')).digest('hex');
}

function own(obj, keys) {
    const out = {};
    for (const k of keys) if (obj && obj[k] !== undefined) out[k] = obj[k];
    return out;
}

module.exports = (app) => {
    let firestore = null;
    try {
        firestore = require('../config/firebaseAdmin').db;
    } catch (e) {
        console.warn('⚠️ studioRoutes: Firebase not configured (read/write will use the mirror only)');
    }

    /* ── إصدار التوكن الدائم (مرة واحدة) ── */
    app.post('/api/studio/token', async (req, res) => {
        const secret = req.headers['x-api-secret'] || req.headers['authorization'];
        if (!secret || !safeEqual(secret, STUDIO_SECRET)) {
            return res.status(403).json({ message: 'Invalid API secret' });
        }
        const { token, payload } = signStudioToken();
        res.json({
            ok: true,
            token,
            scope: payload.scope,
            expiresAt: new Date(payload.exp * 1000).toISOString(),
            hint: 'احفظ هذا التوكن في إعدادات الاستوديو. لا ينتهي قبل عشر سنوات.',
        });
    });

    /* ── فحص الاتصال ── */
    app.get('/api/studio/ping', requireStudio, (req, res) => {
        res.json({
            ok: true,
            service: 'moon-studio',
            firestore: !!firestore,
            site: 'قمر الروايات',
            time: new Date().toISOString(),
        });
    });

    /* ── قائمة كل الروايات ── */
    app.get('/api/studio/novels', requireStudio, async (req, res) => {
        try {
            const search = String(req.query.search || '').trim();
            const page = Math.max(1, parseInt(req.query.page) || 1);
            const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 60));
            const query = {};
            if (search) {
                query.$or = [
                    { title: { $regex: search, $options: 'i' } },
                    { titleEn: { $regex: search, $options: 'i' } },
                    { author: { $regex: search, $options: 'i' } },
                ];
            }
            const [items, total] = await Promise.all([
                Novel.find(query)
                    .select('title titleEn author cover category status tags chapters sourceChaptersCount sourceUrl lastChapterUpdate createdAt')
                    .sort({ lastChapterUpdate: -1, createdAt: -1 })
                    .skip((page - 1) * limit)
                    .limit(limit)
                    .lean(),
                Novel.countDocuments(query),
            ]);
            res.json({
                total,
                page,
                limit,
                novels: items.map((n) => ({
                    id: String(n._id),
                    title: n.title,
                    titleEn: n.titleEn || '',
                    author: n.author || '',
                    cover: n.cover || '',
                    category: n.category || '',
                    status: n.status || '',
                    tags: n.tags || [],
                    chaptersCount: n.sourceChaptersCount || (n.chapters ? n.chapters.length : 0),
                    translatedCount: n.chapters ? n.chapters.length : 0,
                    sourceUrl: n.sourceUrl || '',
                    lastChapterUpdate: n.lastChapterUpdate || n.createdAt || null,
                })),
            });
        } catch (e) {
            console.error('studio novels error:', e);
            res.status(500).json({ message: e.message });
        }
    });

    /* ── تفاصيل رواية + فصولها مع عيّنة لغة ── */
    app.get('/api/studio/novels/:id', requireStudio, async (req, res) => {
        try {
            const { id } = req.params;
            if (!mongoose.Types.ObjectId.isValid(id)) {
                return res.status(400).json({ message: 'معرّف رواية غير صالح' });
            }
            const novel = await Novel.findById(id).lean();
            if (!novel) return res.status(404).json({ message: 'الرواية غير موجودة' });

            const meta = (novel.chapters || [])
                .map((c) => ({ number: Number(c.number), title: c.title || `الفصل ${c.number}` }))
                .filter((c) => Number.isFinite(c.number))
                .sort((a, b) => a.number - b.number);

            let samples = new Map();
            try {
                const rows = await ChapterContentMirror.aggregate([
                    { $match: { novelId: String(id) } },
                    {
                        $project: {
                            number: 1,
                            updatedAt: 1,
                            sample: { $substrCP: [{ $ifNull: ['$content', ''] }, 0, 600] },
                        },
                    },
                ]);
                samples = new Map(rows.map((r) => [Number(r.number), r]));
            } catch (mirrorErr) {
                console.warn('studio chapters mirror read failed:', mirrorErr.message);
            }

            res.json({
                novel: {
                    id: String(novel._id),
                    title: novel.title,
                    titleEn: novel.titleEn || '',
                    author: novel.author || '',
                    cover: novel.cover || '',
                    category: novel.category || '',
                    status: novel.status || '',
                    tags: novel.tags || [],
                    chaptersCount: meta.length,
                    sourceChaptersCount: novel.sourceChaptersCount || meta.length,
                },
                chapters: meta.map((c) => {
                    const s = samples.get(c.number) || {};
                    return {
                        number: c.number,
                        title: c.title,
                        lang: detectLang(s.sample),
                        translated: detectLang(s.sample) === 'ar',
                        sampleAt: s.updatedAt || null,
                    };
                }),
            });
        } catch (e) {
            console.error('studio novel detail error:', e);
            res.status(500).json({ message: e.message });
        }
    });

    /* ── قراءة نص فصل أصلي (خام، بلا تنظيف أو حقوق) ── */
    app.get('/api/studio/novels/:id/chapters/:number', requireStudio, async (req, res) => {
        try {
            const { id } = req.params;
            const number = Number(req.params.number);
            if (!mongoose.Types.ObjectId.isValid(id) || !Number.isFinite(number)) {
                return res.status(400).json({ message: 'بيانات غير صالحة' });
            }
            const novel = await Novel.findById(id).lean();
            if (!novel) return res.status(404).json({ message: 'الرواية غير موجودة' });

            const meta = (novel.chapters || []).find((c) => Number(c.number) === number);

            let content = null;
            try {
                content = await chapterMirror.fetchChapterContent(firestore, id, number);
            } catch (e) {
                const mirror = await ChapterContentMirror.findOne({ novelId: String(id), number }).lean();
                content = mirror ? mirror.content : null;
                if (content === null) {
                    return res.status(503).json({ message: `تعذر قراءة الفصل: ${e.message}` });
                }
            }
            if (content === null || content === undefined) {
                return res.status(404).json({ message: 'محتوى الفصل غير موجود' });
            }

            res.json({
                novelId: String(novel._id),
                novelTitle: novel.title,
                number,
                title: meta ? meta.title : `الفصل ${number}`,
                content,
                chars: String(content).length,
                lang: detectLang(content),
                hash: hashContent(content),
            });
        } catch (e) {
            console.error('studio chapter read error:', e);
            res.status(500).json({ message: e.message });
        }
    });

    /* ── كتابة الترجمة مكان الفصل الأصلي ── */
    app.put('/api/studio/novels/:id/chapters/:number', requireStudio, async (req, res) => {
        const { id } = req.params;
        const number = Number(req.params.number);
        const { content, title, expectedHash, jobId, quality } = req.body || {};

        if (!mongoose.Types.ObjectId.isValid(id) || !Number.isFinite(number)) {
            return res.status(400).json({ message: 'بيانات غير صالحة' });
        }
        if (!content || String(content).trim().length < 100) {
            return res.status(400).json({ message: 'نص الترجمة فارغ أو قصير جداً' });
        }

        try {
            const novel = await Novel.findById(id);
            if (!novel) return res.status(404).json({ message: 'الرواية غير موجودة' });

            // حماية من الكتابة فوق تغيير حصل بعد قراءة المصدر.
            let current = null;
            try {
                current = await chapterMirror.fetchChapterContent(firestore, id, number);
            } catch {
                const mirror = await ChapterContentMirror.findOne({ novelId: String(id), number }).lean();
                current = mirror ? mirror.content : null;
            }
            const currentHash = current === null ? null : hashContent(current);
            if (expectedHash && currentHash && expectedHash !== currentHash) {
                return res.status(409).json({
                    message: 'تغيّر الفصل في الموقع بعد قراءته. أعد جلب المصدر قبل الكتابة.',
                    currentHash,
                });
            }

            const clean = String(content).trim();
            const newTitle = (title && String(title).trim().slice(0, 300)) || null;

            if (firestore) {
                const data = { content: clean, lastUpdated: new Date() };
                if (newTitle) data.title = newTitle;
                await firestore
                    .collection('novels')
                    .doc(String(novel._id))
                    .collection('chapters')
                    .doc(String(number))
                    .set(data, { merge: true });
            }
            chapterMirror.upsertMirror(String(novel._id), number, clean);

            const idx = (novel.chapters || []).findIndex((c) => Number(c.number) === number);
            if (idx === -1) {
                novel.chapters.push({
                    number,
                    title: newTitle || `الفصل ${number}`,
                    createdAt: new Date(),
                    views: 0,
                });
            } else if (newTitle) {
                novel.chapters[idx].title = newTitle;
            }
            novel.lastChapterUpdate = new Date();
            await novel.save();

            res.json({
                ok: true,
                novelId: String(novel._id),
                number,
                chars: clean.length,
                hash: hashContent(clean),
                title: newTitle || (idx === -1 ? `الفصل ${number}` : novel.chapters[idx].title),
                jobId: jobId || null,
                quality: quality || null,
                savedAt: new Date().toISOString(),
            });
        } catch (e) {
            console.error('studio chapter write error:', e);
            res.status(500).json({ message: e.message });
        }
    });
};

module.exports.detectLang = detectLang;
module.exports.verifyStudioToken = verifyStudioToken;
module.exports.signStudioToken = signStudioToken;
