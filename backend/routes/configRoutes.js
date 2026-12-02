/**
 * 🌐 روابط النظام العامة (App Config)
 * GET /api/config — عام: يقرأ منه الموقع روابط الخادم/السكرابر عند الإقلاع
 * PUT /api/config — المشرف فقط: تعديل الروابط من واجهة الموقع
 * (لوحة التحكم ← إعدادات الروابط)
 */
module.exports = (app, verifyToken, verifyAdmin) => {
    const AppConfig = require('../models/appConfig.model.js');

    const DEFAULT_API_BASE = (process.env.PUBLIC_BASE_URL || 'https://c-floww-production.up.railway.app').replace(/\/+$/, '');
    const DEFAULT_SCRAPER_URL = (process.env.SCRAPER_SERVICE_URL || 'https://scraper-new-production.up.railway.app').replace(/\/+$/, '');

    const _normalize = (raw) => String(raw ?? '').trim().replace(/\/+$/, '');
    const _withScheme = (u) => (u && !/^https?:\/\//i.test(u) ? `https://${u}` : u);
    const _isValid = (u) => !u || (/^https?:\/\/[^\s]+$/i.test(u) && u.length <= 300);

    const _readConfig = async () => {
        try {
            const cfg = await AppConfig.findOne({ key: 'global' }).lean();
            return {
                apiBaseUrl: ((cfg && cfg.apiBaseUrl) || DEFAULT_API_BASE).replace(/\/+$/, ''),
                scraperUrl: ((cfg && cfg.scraperUrl) || DEFAULT_SCRAPER_URL).replace(/\/+$/, ''),
                updatedAt: (cfg && cfg.updatedAt) || null,
            };
        } catch {
            // لا نفشل أبداً — الموقع يعتمد على هذا المسار عند الإقلاع
            return { apiBaseUrl: DEFAULT_API_BASE, scraperUrl: DEFAULT_SCRAPER_URL, updatedAt: null };
        }
    };

    // عام — بلا مصادقة
    app.get('/api/config', async (req, res) => {
        res.json(await _readConfig());
    });

    // المشرف/المساهم فقط
    app.put('/api/config', verifyToken, verifyAdmin, async (req, res) => {
        try {
            const body = req.body || {};
            const update = {};
            if (body.apiBaseUrl !== undefined) {
                const v = _withScheme(_normalize(body.apiBaseUrl));
                if (!_isValid(v)) return res.status(400).json({ error: 'رابط الخادم غير صالح' });
                update.apiBaseUrl = v;
            }
            if (body.scraperUrl !== undefined) {
                const v = _withScheme(_normalize(body.scraperUrl));
                if (!_isValid(v)) return res.status(400).json({ error: 'رابط السكرابر غير صالح' });
                update.scraperUrl = v;
            }
            if (!Object.keys(update).length) return res.status(400).json({ error: 'لا توجد تغييرات' });
            update.updatedAt = new Date();
            await AppConfig.findOneAndUpdate(
                { key: 'global' },
                { $set: update },
                { new: true, upsert: true, setDefaultsOnInsert: true }
            );
            return res.json({ ok: true, ...(await _readConfig()) });
        } catch (e) {
            return res.status(500).json({ error: e.message });
        }
    });
};
